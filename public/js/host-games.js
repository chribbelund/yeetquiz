'use strict';

// Games started from this browser, newest first: [{ pin, hostToken, quizId }].
// Kept in localStorage so the host can get back in after closing the tab.
const hostGames = {
  KEY: 'yeetquiz:host-games',
  all() {
    try {
      const list = JSON.parse(localStorage.getItem(this.KEY));
      return Array.isArray(list) ? list.filter((g) => g && g.pin && g.hostToken) : [];
    } catch (_) { return []; }
  },
  store(list) {
    try { localStorage.setItem(this.KEY, JSON.stringify(list.slice(0, 20))); } catch (_) { /* storage blocked or full */ }
  },
  add(game) { this.store([game, ...this.all().filter((g) => g.pin !== game.pin)]); },
  remove(pin) { this.store(this.all().filter((g) => g.pin !== pin)); },
};
