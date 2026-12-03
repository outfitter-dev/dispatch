import { defineConfig } from 'oxlint';
import ultracite from 'ultracite/oxlint/core';

export default defineConfig({
  extends: [ultracite],
  rules: {
    'no-warning-comments': [
      'error',
      {
        location: 'start',
        terms: ['todo:', 'fixme', 'xxx'],
      },
    ],
  },
});
