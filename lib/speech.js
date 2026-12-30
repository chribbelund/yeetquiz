'use strict';

// Reads questions aloud with Supertonic 3, an open voice model that speaks both
// Swedish and English. It runs on the CPU inside this process (on a worker
// thread), so nothing is sent to an outside service.

const fs = require('fs');
const os = require('os');
const path = require('path');

// The model has ten speakers: 0-4 are female (F1-F5), 5-9 are male (M1-M5).
const VOICES = { F1: 0, F2: 1, F3: 2, F4: 3, F5: 4, M1: 5, M2: 6, M3: 7, M4: 8, M5: 9 };
const DEFAULT_VOICE = 'M1';
const STEPS = 8; // more steps sound slightly better but take longer
const MAX_WAITING = 20; // clips waiting to be made, across all games
const CACHE_CLIPS = 40; // a clip is roughly 0.5 MB

// Without true/false: the app fills those in itself, in English, whatever the quiz.
const SV_WORDS = new Set('och att det som är en ett på av för med den till inte om har de vad vilken vilket vilka vem var när hur många mycket heter hette kallas ligger finns från eller vid under efter här där blev kan ska sant falskt stad land år detta dessa sin sitt sina'.split(' '));
const EN_WORDS = new Set('the of and to in is was are were what which who whom where when how many much does did do has have had that this these those from with for by an on at it its not name called located'.split(' '));

/** 'sv' or 'en', from whichever language's everyday words show up most. */
function detectLanguage(text) {
  let sv = 0;
  let en = 0;
  for (const word of String(text).normalize('NFC').toLowerCase().match(/\p{L}+/gu) || []) {
    if (SV_WORDS.has(word)) sv += 1;
    else if (EN_WORDS.has(word)) en += 1;
    // Weaker hint: an English question can mention Malmö.
    else if (/[åäö]/.test(word)) sv += 0.5;
  }
  return sv > en ? 'sv' : 'en';
}

/** The whole quiz decides, so a short question like "Pippi?" still gets it right. */
function quizLanguage(quiz) {
  return detectLanguage(quiz.questions.map((q) => `${q.question} ${(q.answers || []).join(' ')}`).join(' '));
}

/** Drop what sounds bad out loud: links, emojis and fill-in-the-blank lines. */
function speakable(text) {
  const t = String(text)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}\u{20E3}]/gu, ' ')
    .replace(/_{2,}/g, ' … ')
    .replace(/\s+/g, ' ')
    .trim();
  return /[\p{L}\p{N}]/u.test(t) ? t : '';
}

/** Mono 16-bit WAV. */
function encodeWav(samples, sampleRate) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return buf;
}

class Speech {
  constructor({ modelDir, name = '' }) {
    this.modelDir = modelDir;
    this.off = ['OFF', 'NONE', 'FALSE', '0'].includes(name);
    this.voice = Object.hasOwn(VOICES, name) ? name : DEFAULT_VOICE;
    if (name && !this.off && name !== this.voice) console.warn(`Unknown VOICE "${name}", using ${DEFAULT_VOICE}`);
    this.waiting = 0;
    this.tts = null;
    this.sherpa = null;
    this.cache = new Map(); // "lang|text" -> Promise<{ wav, ms } | null>
    this.chain = Promise.resolve(); // one clip at a time, so the game stays responsive
  }

  get available() { return !!this.tts; }

  /** Never throws: without the model the game simply runs silently. */
  async load() {
    if (this.off) return;
    const file = (f) => path.join(this.modelDir, f);
    if (!fs.existsSync(file('voice.bin'))) {
      console.log(`Reading aloud is off: no voice model in ${this.modelDir} (run "npm run fetch-voice")`);
      return;
    }
    try {
      this.sherpa = require('sherpa-onnx-node');
      this.tts = await this.sherpa.OfflineTts.createAsync({
        model: {
          supertonic: {
            durationPredictor: file('duration_predictor.int8.onnx'),
            textEncoder: file('text_encoder.int8.onnx'),
            vectorEstimator: file('vector_estimator.int8.onnx'),
            vocoder: file('vocoder.int8.onnx'),
            ttsJson: file('tts.json'),
            unicodeIndexer: file('unicode_indexer.bin'),
            voiceStyle: file('voice.bin'),
          },
          numThreads: Math.max(1, Math.min(4, os.cpus().length - 1)),
          provider: 'cpu',
        },
        maxNumSentences: 1,
      });
      console.log(`Reading aloud is on (voice ${this.voice})`);
    } catch (e) {
      console.warn('Reading aloud is off, the voice model could not load:', e.message);
    }
  }

  /** Resolves to { wav, ms }, or null when there is nothing to say or it failed. */
  clip(text, lang) {
    const say = speakable(text);
    if (!this.tts || !say) return Promise.resolve(null);
    const key = `${lang}|${say}`;
    let promise = this.cache.get(key);
    if (promise) {
      this.cache.delete(key); // re-added below as the most recently used
    } else {
      // Better a silent question than one that is read minutes late.
      if (this.waiting >= MAX_WAITING) return Promise.resolve(null);
      this.waiting += 1;
      promise = this.chain.then(() => this.synthesize(say, lang)).catch((e) => {
        console.warn('Could not read a question aloud:', e.message);
        this.cache.delete(key);
        return null;
      }).finally(() => { this.waiting -= 1; });
      this.chain = promise;
    }
    this.cache.set(key, promise);
    if (this.cache.size > CACHE_CLIPS) this.cache.delete(this.cache.keys().next().value);
    return promise;
  }

  async synthesize(text, lang) {
    const audio = await this.tts.generateAsync({
      text,
      enableExternalBuffer: false,
      generationConfig: new this.sherpa.GenerationConfig({
        sid: VOICES[this.voice], speed: 1, numSteps: STEPS, extra: { lang },
      }),
    });
    if (!audio.samples.length) throw new Error('the voice model returned no audio');
    return {
      wav: encodeWav(audio.samples, audio.sampleRate),
      ms: Math.round((audio.samples.length / audio.sampleRate) * 1000),
    };
  }
}

module.exports = { Speech, detectLanguage, quizLanguage, speakable };
