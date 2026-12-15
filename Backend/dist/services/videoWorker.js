"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.generateVideoForTopic = exports.getMediaDuration = void 0;
const db_1 = require("../db");
const puppeteer_1 = __importDefault(require("puppeteer"));
const elevenlabs_1 = require("elevenlabs");
const fluent_ffmpeg_1 = __importDefault(require("fluent-ffmpeg"));
const freeTTS_1 = require("./freeTTS");
const ffmpeg_1 = __importDefault(require("@ffmpeg-installer/ffmpeg"));
const ffprobe_1 = __importDefault(require("@ffprobe-installer/ffprobe"));
const generative_ai_1 = require("@google/generative-ai");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const uuid_1 = require("uuid");
fluent_ffmpeg_1.default.setFfmpegPath(ffmpeg_1.default.path);
fluent_ffmpeg_1.default.setFfprobePath(ffprobe_1.default.path);
const TEMP_DIR = path_1.default.join(__dirname, '../../../temp_video');
const OUTPUT_DIR = path_1.default.join(__dirname, '../../../public/videos');
if (!fs_1.default.existsSync(TEMP_DIR))
    fs_1.default.mkdirSync(TEMP_DIR, { recursive: true });
if (!fs_1.default.existsSync(OUTPUT_DIR))
    fs_1.default.mkdirSync(OUTPUT_DIR, { recursive: true });
// Helper to probe media duration in seconds
const getMediaDuration = (filePath) => {
    return new Promise((resolve, reject) => {
        fluent_ffmpeg_1.default.ffprobe(filePath, (err, metadata) => {
            if (err)
                return reject(err);
            const duration = metadata?.format?.duration || 0;
            resolve(Number(duration));
        });
    });
};
exports.getMediaDuration = getMediaDuration;
// Count words in text
const countWords = (text) => {
    if (!text)
        return 0;
    return text.trim().split(/\s+/).filter(Boolean).length;
};
/**
 * Expand narration scripts using Gemini to match the target lecture duration.
 * Speaking rate: ~135 WPM (~2.25 words per second).
 */
const expandSlideScriptsForDuration = async (topicTitle, slides, targetDurationMinutes) => {
    if (!process.env.GEMINI_API_KEY) {
        return slides.map(s => s.script || s.title || 'Moving to the next slide.');
    }
    const targetTotalSeconds = targetDurationMinutes * 60;
    const targetTotalWords = Math.round(targetTotalSeconds * 2.25);
    const targetWordsPerSlide = Math.max(30, Math.round(targetTotalWords / Math.max(1, slides.length)));
    console.log(`[VideoWorker] Expanding narration: target ${targetDurationMinutes} min (${targetTotalSeconds}s), total ~${targetTotalWords} words (~${targetWordsPerSlide} words/slide across ${slides.length} slides)`);
    const genAI = new generative_ai_1.GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const CANDIDATE_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'];
    const slidesOverview = slides.map((s, idx) => {
        const bullets = (s.bullets || []).join('; ');
        return `Slide ${idx + 1}: Title: "${s.title || ''}" | Key Points: ${bullets || 'Overview'}`;
    }).join('\n');
    const prompt = `You are an expert university professor delivering a structured ${targetDurationMinutes}-minute lecture on the topic: "${topicTitle}".

SLIDES OUTLINE:
${slidesOverview}

TARGET DURATION & SPEAKING RATE REQUIREMENTS:
- Total allocated lecture duration: ${targetDurationMinutes} minutes (${targetTotalSeconds} seconds).
- Expected conversational academic speaking rate: ~135 words per minute.
- TOTAL REQUIRED WORD COUNT ACROSS ALL SLIDES: Approximately ${targetTotalWords} words (averaging ~${targetWordsPerSlide} words per slide).

PEDAGOGICAL INSTRUCTIONS:
1. Write a complete, immersive, faculty-spoken narration script for EVERY slide (from Slide 1 to Slide ${slides.length}).
2. Thoroughly explain concepts, provide concrete industrial or real-world examples, unpack technical terms, explain diagrams/flows, and provide smooth academic transitions.
3. Distribute the narration evenly so the sum of all words closely reaches ${targetTotalWords} words.
4. DO NOT use artificial repetition, empty filler, or meta-commentary like "In this slide". Speak directly and naturally to the students.
5. Return ONLY a valid JSON array containing exactly ${slides.length} strings, where each element is the spoken narration for that slide:
["Narration for slide 1...", "Narration for slide 2...", ...]`;
    for (const modelName of CANDIDATE_MODELS) {
        try {
            const model = genAI.getGenerativeModel({ model: modelName });
            const result = await model.generateContent(prompt);
            let text = result.response.text().trim();
            text = text.replace(/```json/gi, '').replace(/```/g, '').trim();
            const firstBracket = text.indexOf('[');
            const lastBracket = text.lastIndexOf(']');
            if (firstBracket !== -1 && lastBracket !== -1) {
                text = text.substring(firstBracket, lastBracket + 1);
            }
            const parsed = JSON.parse(text);
            if (Array.isArray(parsed) && parsed.length === slides.length) {
                console.log(`[VideoWorker] Successfully generated duration-aware script with model "${modelName}". Total generated words: ${parsed.reduce((acc, s) => acc + countWords(s), 0)}`);
                return parsed;
            }
        }
        catch (err) {
            console.warn(`[VideoWorker] Model "${modelName}" failed to expand script:`, err.message);
        }
    }
    return slides.map(s => s.script || s.title || 'Moving to the next slide.');
};
/**
 * Escape HTML special characters and render **bold** markdown spans.
 */
const escapeHtml = (text) => String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const formatInlineHtml = (text) => escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong style="color:#F8FAFC;font-weight:700;">$1</strong>');
/**
 * Render the body HTML for any of the 7 supported slide layouts.
 */
const renderSlideBodyHtml = (slide) => {
    const layout = slide.layout || '';
    const diagram = slide.diagram || {};
    const dType = diagram.type || '';
    if (layout === 'process_flow' || dType === 'flowchart') {
        const nodes = Array.isArray(diagram.nodes) ? diagram.nodes.slice(0, 5) : [];
        if (nodes.length > 0) {
            return `
        <div class="flow-grid" style="grid-template-columns: repeat(${Math.min(4, nodes.length)}, 1fr);">
          ${nodes.map((node, idx) => `
            <div class="card flow-card">
              <div class="step-pill">${escapeHtml(node.step || `0${idx + 1}`)}</div>
              <div class="card-title">${escapeHtml(node.label || '')}</div>
              ${node.description ? `<div class="card-desc">${escapeHtml(node.description)}</div>` : ''}
            </div>
          `).join('')}
        </div>
      `;
        }
    }
    if (layout === 'comparison' || dType === 'comparison') {
        const leftItems = Array.isArray(diagram.leftItems) ? diagram.leftItems : [];
        const rightItems = Array.isArray(diagram.rightItems) ? diagram.rightItems : [];
        return `
      <div class="two-col">
        <div class="card card-indigo">
          <div class="col-title indigo-text">${escapeHtml(diagram.leftTitle || 'Approach A')}</div>
          <ul class="compact-list">
            ${leftItems.map((item) => `<li>${formatInlineHtml(item)}</li>`).join('')}
          </ul>
        </div>
        <div class="card card-teal">
          <div class="col-title teal-text">${escapeHtml(diagram.rightTitle || 'Approach B')}</div>
          <ul class="compact-list">
            ${rightItems.map((item) => `<li>${formatInlineHtml(item)}</li>`).join('')}
          </ul>
        </div>
      </div>
    `;
    }
    if (layout === 'cards_grid' || dType === 'grid') {
        const cards = Array.isArray(diagram.cards) ? diagram.cards.slice(0, 4) : [];
        if (cards.length > 0) {
            return `
        <div class="two-col-grid">
          ${cards.map((card) => `
            <div class="card">
              <div class="col-title indigo-text">${escapeHtml(card.title || '')}</div>
              <ul class="compact-list">
                ${(card.items || []).map((it) => `<li>${formatInlineHtml(it)}</li>`).join('')}
              </ul>
            </div>
          `).join('')}
        </div>
      `;
        }
    }
    if (layout === 'case_study' || dType === 'case_study') {
        const outcomes = Array.isArray(diagram.outcomes) ? diagram.outcomes : [];
        return `
      <div class="two-col">
        <div class="card card-amber">
          <div class="col-title amber-text">${escapeHtml(diagram.challengeTitle || 'Challenge & Context')}</div>
          <p class="body-para">${formatInlineHtml(diagram.challengeDesc || '')}</p>
        </div>
        <div class="card card-emerald">
          <div class="col-title emerald-text">${escapeHtml(diagram.solutionTitle || 'Solution & Impact')}</div>
          <p class="body-para">${formatInlineHtml(diagram.solutionDesc || '')}</p>
          ${outcomes.length > 0 ? `
            <ul class="compact-list emerald-list">
              ${outcomes.map((o) => `<li>&#10003; ${formatInlineHtml(o)}</li>`).join('')}
            </ul>
          ` : ''}
        </div>
      </div>
    `;
    }
    if (layout === 'discussion' || dType === 'discussion') {
        const points = Array.isArray(diagram.discussionPoints) ? diagram.discussionPoints : (slide.bullets || []);
        return `
      <div class="stack">
        <div class="card card-amber-soft">
          <div class="step-pill amber-pill">Class Discussion</div>
          <div class="question-text">${formatInlineHtml(diagram.question || slide.title || '')}</div>
        </div>
        ${points.length > 0 ? `
          <div class="card">
            <div class="col-title teal-text">Key Discussion Angles</div>
            <ul class="compact-list">
              ${points.map((p) => `<li>${formatInlineHtml(p)}</li>`).join('')}
            </ul>
          </div>
        ` : ''}
      </div>
    `;
    }
    if (layout === 'summary' || dType === 'summary') {
        const takeaways = Array.isArray(diagram.takeaways) ? diagram.takeaways : [];
        if (takeaways.length > 0) {
            return `
        <div class="stack">
          ${takeaways.map((t) => `
            <div class="takeaway-row">
              <div class="check-badge">&#10003;</div>
              <div class="takeaway-text">
                <strong>${escapeHtml(t.title || '')}:</strong> ${formatInlineHtml(t.desc || '')}
              </div>
            </div>
          `).join('')}
        </div>
      `;
        }
    }
    // Default: standard bullet list
    const bullets = Array.isArray(slide.bullets) ? slide.bullets : [];
    return `
    <ul class="standard-list">
      ${bullets.map((b) => `<li>${formatInlineHtml(b)}</li>`).join('')}
    </ul>
  `;
};
/**
 * Generate audio for a slide script using ElevenLabs with fallback to free TTS (XTTS / Google TTS).
 */
const synthesizeSlideAudio = async (elevenlabs, voiceId, script, outputPath, speakerSamplePath) => {
    try {
        const audioStream = await elevenlabs.textToSpeech.convert(voiceId, {
            output_format: 'mp3_44100_128',
            text: script,
            model_id: 'eleven_multilingual_v2',
        });
        const writeStream = fs_1.default.createWriteStream(outputPath);
        audioStream.pipe(writeStream);
        await new Promise((resolve, reject) => {
            writeStream.on('finish', resolve);
            writeStream.on('error', reject);
        });
    }
    catch (elevenErr) {
        console.warn(`[VideoWorker] ElevenLabs TTS failed (Status ${elevenErr?.statusCode || 'ERR'}). Falling back to Free TTS:`, elevenErr?.message || elevenErr);
        await (0, freeTTS_1.synthesizeFreeTTS)(script, outputPath, speakerSamplePath);
    }
};
/**
 * Main worker for generating the synchronized lecture video.
 */
const generateVideoForTopic = async (topicId, userId) => {
    const db = (0, db_1.getDB)();
    try {
        // 1. Mark as processing
        await db.collection('content').updateOne({ topic_id: topicId }, { $set: { video_status: 'PROCESSING' } });
        const content = await db.collection('content').findOne({ topic_id: topicId });
        if (!content || !content.ppt_content || !Array.isArray(content.ppt_content) || content.ppt_content.length === 0) {
            throw new Error('Content or slides not found for this topic');
        }
        const topic = await db.collection('topics').findOne({ id: topicId });
        const topicTitle = topic?.title || 'Academic Topic';
        // Retrieve authenticated faculty member's custom voice ID
        const user = await db.collection('users').findOne({ id: userId });
        const voiceIdToUse = user?.custom_voice_id || user?.voice_id || '21m00Tcm4TlvDq8ikWAM'; // Rachel (Default)
        console.log(`[VideoWorker] Using voice ID "${voiceIdToUse}" for faculty "${user?.name || userId}"`);
        // Target duration in minutes (constrained to 2–20 minutes)
        const rawMinutes = content.duration_minutes || 5;
        const targetMinutes = Math.max(2, Math.min(20, Math.round(rawMinutes)));
        const targetSeconds = targetMinutes * 60;
        const toleranceSeconds = Math.max(2, targetSeconds * 0.02); // ±2% or ±2s
        console.log(`[VideoWorker] Processing video for topic: "${topicTitle}". Target: ${targetMinutes}m (${targetSeconds}s ±${toleranceSeconds.toFixed(1)}s)`);
        const slides = content.ppt_content;
        const elevenlabs = process.env.ELEVENLABS_API_KEY
            ? new elevenlabs_1.ElevenLabsClient({ apiKey: process.env.ELEVENLABS_API_KEY })
            : null;
        // Step A: Duration-aware narration script check & expansion
        const currentWordCount = slides.reduce((acc, s) => acc + countWords(s.script || ''), 0);
        const targetWords = Math.round(targetSeconds * 2.25);
        let slideScripts;
        // If existing scripts are less than 75% of target words, expand them
        if (currentWordCount < targetWords * 0.75) {
            console.log(`[VideoWorker] Existing script word count (${currentWordCount}) is below target (~${targetWords} words). Expanding scripts with Gemini...`);
            slideScripts = await expandSlideScriptsForDuration(topicTitle, slides, targetMinutes);
        }
        else {
            slideScripts = slides.map(s => s.script || s.title || 'Moving to the next slide.');
        }
        // Launch browser for slide rendering
        let browser;
        try {
            browser = await puppeteer_1.default.launch({ headless: true });
        }
        catch (e) {
            console.warn('[VideoWorker] Local Chromium not found. Falling back to system Chrome.', e.message);
            browser = await puppeteer_1.default.launch({ headless: true, channel: 'chrome' });
        }
        const sessionId = (0, uuid_1.v4)();
        const sessionDir = path_1.default.join(TEMP_DIR, sessionId);
        fs_1.default.mkdirSync(sessionDir, { recursive: true });
        const slideAudioPaths = [];
        const slideImagePaths = [];
        const slideDurations = [];
        // Step B: Render slides and synthesize narration audio
        for (let i = 0; i < slides.length; i++) {
            const slide = slides[i];
            const slideImagePath = path_1.default.join(sessionDir, `slide_${i}.png`);
            const slideAudioPath = path_1.default.join(sessionDir, `slide_${i}.mp3`);
            const script = slideScripts[i] || slide.title || 'Moving to next slide.';
            // B1. Render Slide Image
            const page = await browser.newPage();
            await page.setViewport({ width: 1280, height: 720 });
            const slideBodyHtml = renderSlideBodyHtml(slide);
            const html = `
        <!DOCTYPE html>
        <html>
          <head>
            <meta charset="utf-8">
            <style>
              * { box-sizing: border-box; }
              body {
                margin: 0;
                padding: 48px 72px 84px 72px;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
                background: linear-gradient(135deg, #0b0f19 0%, #151c2e 100%);
                color: #FFFFFF;
                height: 720px;
                width: 1280px;
                position: relative;
                overflow: hidden;
              }
              .accent-bar {
                height: 8px;
                width: 100%;
                background: linear-gradient(90deg, #6366F1 0%, #A855F7 100%);
                position: absolute;
                top: 0;
                left: 0;
              }
              .topic-badge {
                font-size: 15px;
                font-weight: 600;
                color: #818CF8;
                text-transform: uppercase;
                letter-spacing: 1px;
                margin-bottom: 10px;
              }
              h1 {
                font-size: 38px;
                font-weight: 700;
                line-height: 1.2;
                margin: 0 0 26px 0;
                border-bottom: 2px solid #2d3748;
                padding-bottom: 16px;
                color: #F8FAFC;
              }
              .standard-list {
                font-size: 24px;
                line-height: 1.55;
                color: #CBD5E1;
                padding-left: 32px;
                margin: 0;
              }
              .standard-list li { margin-bottom: 14px; }
              .flow-grid {
                display: grid;
                gap: 18px;
                margin-top: 12px;
              }
              .two-col {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 24px;
              }
              .two-col-grid {
                display: grid;
                grid-template-columns: 1fr 1fr;
                gap: 18px;
              }
              .stack {
                display: flex;
                flex-direction: column;
                gap: 14px;
              }
              .card {
                background: rgba(15, 23, 42, 0.85);
                border: 1px solid rgba(99, 102, 241, 0.35);
                border-radius: 14px;
                padding: 20px 22px;
              }
              .flow-card { text-align: center; padding: 24px 18px; }
              .card-indigo { border-color: rgba(99, 102, 241, 0.5); }
              .card-teal { border-color: rgba(20, 184, 166, 0.5); }
              .card-amber { border-color: rgba(245, 158, 11, 0.5); }
              .card-amber-soft { border-color: rgba(245, 158, 11, 0.55); background: rgba(245, 158, 11, 0.1); }
              .card-emerald { border-color: rgba(16, 185, 129, 0.5); }
              .step-pill {
                display: inline-block;
                background: rgba(99, 102, 241, 0.25);
                color: #A5B4FC;
                font-size: 14px;
                font-weight: 700;
                padding: 4px 10px;
                border-radius: 6px;
                margin-bottom: 10px;
              }
              .amber-pill { background: rgba(245, 158, 11, 0.25); color: #FCD34D; }
              .card-title { font-size: 20px; font-weight: 700; color: #F8FAFC; margin-bottom: 8px; }
              .card-desc { font-size: 16px; line-height: 1.45; color: #94A3B8; }
              .col-title { font-size: 20px; font-weight: 700; margin-bottom: 12px; }
              .indigo-text { color: #A5B4FC; }
              .teal-text { color: #5EEAD4; }
              .amber-text { color: #FCD34D; }
              .emerald-text { color: #6EE7B7; }
              .compact-list {
                margin: 0;
                padding-left: 20px;
                font-size: 18px;
                line-height: 1.45;
                color: #CBD5E1;
              }
              .compact-list li { margin-bottom: 8px; }
              .emerald-list { list-style: none; padding-left: 0; color: #A7F3D0; margin-top: 10px; }
              .body-para { font-size: 18px; line-height: 1.5; color: #CBD5E1; margin: 0 0 10px 0; }
              .question-text { font-size: 22px; font-weight: 600; line-height: 1.4; color: #F8FAFC; }
              .takeaway-row {
                display: flex;
                align-items: center;
                gap: 16px;
                background: rgba(15, 23, 42, 0.85);
                border: 1px solid rgba(16, 185, 129, 0.35);
                border-radius: 12px;
                padding: 14px 20px;
              }
              .check-badge {
                width: 30px;
                height: 30px;
                border-radius: 50%;
                background: rgba(16, 185, 129, 0.2);
                color: #34D399;
                font-weight: 700;
                font-size: 16px;
                display: flex;
                align-items: center;
                justify-content: center;
                flex-shrink: 0;
              }
              .takeaway-text { font-size: 18px; line-height: 1.4; color: #CBD5E1; }
              .footer {
                position: absolute;
                bottom: 32px;
                left: 72px;
                right: 72px;
                display: flex;
                justify-content: space-between;
                align-items: center;
                color: #64748B;
                font-size: 18px;
                border-top: 1px solid #1E293B;
                padding-top: 12px;
              }
            </style>
          </head>
          <body>
            <div class="accent-bar"></div>
            <div class="topic-badge">${escapeHtml(topicTitle)}</div>
            <h1>${escapeHtml((slide.title || 'Slide ' + (i + 1)).replace(/\*\*/g, ''))}</h1>
            ${slideBodyHtml}
            <div class="footer">
              <span>TeachAI Academic Lecture</span>
              <span>Slide ${i + 1} of ${slides.length}</span>
            </div>
          </body>
        </html>
      `;
            await page.setContent(html);
            await page.screenshot({ path: slideImagePath });
            await page.close();
            // B2. Synthesize audio — honor user's local XTTS profile or ElevenLabs with free TTS fallback
            let speakerSamplePath = user?.voice_sample_path;
            if (!speakerSamplePath || !fs_1.default.existsSync(speakerSamplePath)) {
                const uploadsDir = path_1.default.join(__dirname, '../../../uploads/voices');
                const mp3Fallback = path_1.default.join(uploadsDir, `faculty_${userId}.mp3`);
                const wavFallback = path_1.default.join(uploadsDir, `faculty_${userId}.wav`);
                if (fs_1.default.existsSync(mp3Fallback))
                    speakerSamplePath = mp3Fallback;
                else if (fs_1.default.existsSync(wavFallback))
                    speakerSamplePath = wavFallback;
            }
            const useLocalVoice = user?.voice_provider === 'xtts_local' || voiceIdToUse.startsWith('local_');
            if (!useLocalVoice && process.env.ELEVENLABS_API_KEY && elevenlabs) {
                await synthesizeSlideAudio(elevenlabs, voiceIdToUse, script, slideAudioPath, speakerSamplePath);
            }
            else {
                await (0, freeTTS_1.synthesizeFreeTTS)(script, slideAudioPath, speakerSamplePath);
            }
            // B3. Measure audio duration with ffprobe
            const duration = await (0, exports.getMediaDuration)(slideAudioPath);
            slideDurations.push(duration);
            slideAudioPaths.push(slideAudioPath);
            slideImagePaths.push(slideImagePath);
            console.log(`[VideoWorker] Slide ${i + 1}/${slides.length}: audio duration = ${duration.toFixed(2)}s`);
        }
        await browser.close();
        // Step C: Audio Duration Calibration & Validation
        let totalAudioSeconds = slideDurations.reduce((a, b) => a + b, 0);
        console.log(`[VideoWorker] Initial total audio: ${totalAudioSeconds.toFixed(2)}s (Target: ${targetSeconds}s, tolerance: ±${toleranceSeconds.toFixed(1)}s)`);
        // Calculate tempo adjustment factor if calibration is needed to strictly match target duration
        // FFmpeg atempo supports 0.5 to 2.0; we keep it within safe natural range [0.85, 1.15]
        let tempoFactor = 1.0;
        if (Math.abs(totalAudioSeconds - targetSeconds) > toleranceSeconds && totalAudioSeconds > 10) {
            // tempo = current / target. E.g. current 270s, target 300s => tempo = 270 / 300 = 0.90 (slows down speech slightly)
            tempoFactor = Math.max(0.85, Math.min(1.15, totalAudioSeconds / targetSeconds));
            console.log(`[VideoWorker] Calibrating audio tempo factor: ${tempoFactor.toFixed(4)} to achieve target duration`);
        }
        // Step D: Combine Slide Image + Calibrated Audio into slide videos
        const slideVideos = [];
        for (let i = 0; i < slides.length; i++) {
            const slideVideoPath = path_1.default.join(sessionDir, `slide_${i}.mp4`);
            const imgPath = slideImagePaths[i];
            let audPath = slideAudioPaths[i];
            // If tempo adjustment is applied
            if (Math.abs(tempoFactor - 1.0) > 0.01) {
                const calibratedAudioPath = path_1.default.join(sessionDir, `slide_${i}_calibrated.mp3`);
                await new Promise((resolve, reject) => {
                    (0, fluent_ffmpeg_1.default)()
                        .input(audPath)
                        .audioFilters(`atempo=${tempoFactor.toFixed(4)}`)
                        .save(calibratedAudioPath)
                        .on('end', () => resolve())
                        .on('error', reject);
                });
                audPath = calibratedAudioPath;
            }
            await new Promise((resolve, reject) => {
                (0, fluent_ffmpeg_1.default)()
                    .input(imgPath)
                    .loop()
                    .input(audPath)
                    .videoCodec('libx264')
                    .audioCodec('aac')
                    .outputOptions([
                    '-shortest',
                    '-pix_fmt yuv420p',
                    '-tune stillimage',
                    '-r 25'
                ])
                    .save(slideVideoPath)
                    .on('end', () => resolve())
                    .on('error', (err) => reject(err));
            });
            slideVideos.push(slideVideoPath);
        }
        // Step E: Concatenate all slide videos into final MP4
        const finalVideoName = `${topicId}_${Date.now()}.mp4`;
        const finalVideoPath = path_1.default.join(OUTPUT_DIR, finalVideoName);
        const listPath = path_1.default.join(sessionDir, 'inputs.txt');
        const listContent = slideVideos.map(v => `file '${v.replace(/\\/g, '/')}'`).join('\n');
        fs_1.default.writeFileSync(listPath, listContent);
        await new Promise((resolve, reject) => {
            (0, fluent_ffmpeg_1.default)()
                .input(listPath)
                .inputOptions(['-f concat', '-safe 0'])
                .outputOptions('-c copy')
                .save(finalVideoPath)
                .on('end', () => resolve())
                .on('error', (err) => reject(err));
        });
        // Step F: Use FFprobe to validate final video duration
        const finalDuration = await (0, exports.getMediaDuration)(finalVideoPath);
        console.log(`[VideoWorker] Final MP4 generated: ${finalVideoName} | Measured duration: ${finalDuration.toFixed(2)}s (${(finalDuration / 60).toFixed(2)} min). Target: ${targetSeconds}s`);
        // Cleanup temporary files
        try {
            fs_1.default.rmSync(sessionDir, { recursive: true, force: true });
        }
        catch { }
        // Step G: Update DB with COMPLETED status and validated duration
        await db.collection('content').updateOne({ topic_id: topicId }, {
            $set: {
                video_status: 'COMPLETED',
                video_url: `/videos/${finalVideoName}`,
                video_duration_seconds: Math.round(finalDuration),
                updated_at: new Date().toISOString(),
            }
        });
        console.log(`[VideoWorker] Successfully completed video generation for topic "${topicTitle}"`);
    }
    catch (error) {
        console.error(`[VideoWorker] Error for topic ${topicId}:`, error);
        await db.collection('content').updateOne({ topic_id: topicId }, { $set: { video_status: 'FAILED', updated_at: new Date().toISOString() } });
    }
};
exports.generateVideoForTopic = generateVideoForTopic;
