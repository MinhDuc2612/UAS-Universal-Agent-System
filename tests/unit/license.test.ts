import { describe, expect, it } from 'vitest';
import { detectLicense } from '../../src/ecosystem/license.js';

// The usual BSD text never says "BSD": only its clauses tell the two apart.
const bsd = (clauses: string): string =>
  `Copyright 2025 Google Inc.\n\nRedistribution and use in source and binary forms, with or without\nmodification, are permitted provided that the following conditions are met:\n\n${clauses}`;
const two =
  '* Redistributions of source code must retain the above copyright notice.\n* Redistributions in binary form must reproduce the above copyright notice.';

describe('license detection', () => {
  it('knows the BSD licenses by their text, not only by their name', () => {
    expect(detectLicense(bsd(two))).toBe('BSD-2-Clause');
    expect(
      detectLicense(
        bsd(
          `${two}\n* Neither the name of Google Inc. nor the names of its contributors may be used to endorse products.`
        )
      )
    ).toBe('BSD-3-Clause');
  });
});
