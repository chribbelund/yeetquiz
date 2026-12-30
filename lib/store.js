'use strict';

// Dead simple file storage: one JSON file per quiz in DATA_DIR/quizzes.
// Writes go through a temp file + rename so a crash never leaves half a quiz.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

class QuizStore {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'quizzes');
    fs.mkdirSync(this.dir, { recursive: true });
  }

  file(id) {
    if (!/^[a-z0-9]{6,32}$/i.test(id)) return null;
    return path.join(this.dir, `${id}.json`);
  }

  async list() {
    const names = (await fsp.readdir(this.dir)).filter((n) => n.endsWith('.json'));
    const out = [];
    for (const n of names) {
      try {
        const q = JSON.parse(await fsp.readFile(path.join(this.dir, n), 'utf8'));
        out.push({
          id: q.id,
          title: q.title,
          description: q.description,
          type: q.type || '',
          coverImage: q.coverImage,
          questionCount: q.questions.length,
          answerSeconds: q.questions.reduce((sum, x) => sum + (x.timeLimit || 20), 0),
          createdAt: q.createdAt,
          updatedAt: q.updatedAt,
        });
      } catch (e) {
        console.warn(`Skipping unreadable quiz file ${n}: ${e.message}`);
      }
    }
    return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  async get(id) {
    const f = this.file(id);
    if (!f) return null;
    try {
      return JSON.parse(await fsp.readFile(f, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  async write(quiz) {
    const f = this.file(quiz.id);
    const tmp = `${f}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(quiz, null, 2));
    await fsp.rename(tmp, f);
    return quiz;
  }

  async create(data) {
    const now = new Date().toISOString();
    const id = crypto.randomBytes(6).toString('hex');
    return this.write({ id, ...data, createdAt: now, updatedAt: now });
  }

  async update(id, data) {
    const existing = await this.get(id);
    if (!existing) return null;
    return this.write({ ...existing, ...data, id, updatedAt: new Date().toISOString() });
  }

  async remove(id) {
    const f = this.file(id);
    if (!f) return false;
    try {
      await fsp.unlink(f);
      return true;
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
  }

  async isEmpty() {
    return (await fsp.readdir(this.dir)).filter((n) => n.endsWith('.json')).length === 0;
  }
}

module.exports = { QuizStore };
