// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import axe from 'axe-core';

// ─── Payments-ops screen accessibility (jsdom + axe) ─────────────────────────
// The eleven payments-ops screens render real, money-moving forms. This suite is
// the first component-level test in the repo: it boots a jsdom, renders the
// Processing pricing screen (the one carrying the new Level 2/3 savings panel)
// with its API client stubbed, and pins two things the pure suites cannot —
// that every control is programmatically labelled, and that an axe walk finds no
// serious/critical a11y defect. jsdom does not compute CSS colour, so the
// colour-contrast rule (and the landmark "region" rule, which a single routed
// page fragment trips) are excluded; everything structural and semantic is judged.

vi.mock('../src/api/client', () => {
  // Every api.* call resolves an empty, successful envelope: enough for the
  // screen's mount-time loads to settle without a network or a database.
  const api = new Proxy({}, {
    get: () => async () => ({ success: true, data: {} }),
  });
  return { api };
});

import ProcessingPage from '../src/pages/ProcessingPage';

afterEach(() => cleanup());

async function seriousViolations(container: HTMLElement) {
  const results = await axe.run(container, {
    rules: {
      // jsdom returns no computed styles, so contrast cannot be evaluated here.
      'color-contrast': { enabled: false },
      // A routed page fragment legitimately renders outside a full landmark tree.
      region: { enabled: false },
    },
  });
  return results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
}

describe('Processing pricing screen renders and is reachable', () => {
  it('shows its heading and the Level 2/3 savings panel', async () => {
    render(<ProcessingPage />);
    expect(await screen.findByRole('heading', { name: 'Processing pricing' })).toBeTruthy();
    const panel = await screen.findByRole('heading', { name: /Level 2\/3 data savings/ });
    const section = panel.closest('section');
    expect(section, 'level panel wrapped in a section landmark').toBeTruthy();
  });

  it('labels every control in the Level 2/3 form (no unlabelled inputs)', async () => {
    render(<ProcessingPage />);
    const heading = await screen.findByRole('heading', { name: /Level 2\/3 data savings/ });
    const card = within(heading.closest('section') as HTMLElement);
    // Text fields are associated via their wrapping <label>.
    for (const label of ['Tax / VAT id', 'Customer code', 'Invoice number', 'Tax amount', 'Amount']) {
      expect(card.getByLabelText(label), `field "${label}" is labellable`).toBeTruthy();
    }
    // The primary action carries an accessible name and is a real button.
    expect(card.getByRole('button', { name: /Assess/ })).toBeTruthy();
  });
});

describe('payments-ops primitives are keyboard- and AT-friendly', () => {
  it('the Level 2/3 panel passes an axe walk with no serious or critical violations', async () => {
    const { container } = render(<ProcessingPage />);
    await screen.findByRole('heading', { name: /Level 2\/3 data savings/ });
    const violations = await seriousViolations(container);
    if (violations.length) {
      // Surface the offending rule ids so a regression names itself.
      throw new Error(`axe violations: ${violations.map((v) => `${v.id}(${v.impact})`).join(', ')}`);
    }
    expect(violations).toEqual([]);
  });
});
