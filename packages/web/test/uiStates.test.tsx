// @vitest-environment jsdom
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

// ─── Loading / empty / failure states on a data screen ───────────────────────
// These three states are the difference between a POS that reports "nothing is
// owed" and one that admits it could not reach the server. Until now they were
// only ever checked by eye, and the eye sees a working machine: every page here
// renders its empty state on a network failure too, because the catch block only
// logged. This suite is the render-level pin for the three states, driven through
// one stubbed API client so no network, database or clock is involved.

type Mode = 'pending' | 'empty' | 'rows' | 'fail';
const harness = vi.hoisted(() => ({ mode: 'pending' as Mode }));

vi.mock('../src/api/client', () => {
  const api = new Proxy({}, {
    get: () => async () => {
      if (harness.mode === 'pending') return new Promise(() => { /* never settles */ });
      if (harness.mode === 'fail') throw new Error('ECONNREFUSED');
      if (harness.mode === 'empty') return { success: true, data: [] };
      return {
        success: true,
        data: [{
          id: 'bo-1', productName: 'Electric kettle', quantity: 2, uom: 'ea', outstandingQty: 2,
          depositAmount: 15, status: 'OPEN', expectedAt: null, customer: { name: 'Ada Oyelowo' },
        }],
      };
    },
  });
  return { api };
});

import BackordersPage from '../src/pages/BackordersPage';
import ChannelsPage from '../src/pages/ChannelsPage';

beforeEach(() => { harness.mode = 'pending'; });
afterEach(() => cleanup());

describe('Backorders screen states', () => {
  it('says it is loading while the request is in flight, and does not claim an empty shelf', async () => {
    harness.mode = 'pending';
    render(<BackordersPage />);
    expect(await screen.findByText('Loading…')).toBeTruthy();
    expect(screen.queryByText('Nothing is owed right now.')).toBeNull();
  });

  it('renders the empty state with plain-language copy once the list resolves empty', async () => {
    harness.mode = 'empty';
    render(<BackordersPage />);
    expect(await screen.findByText('Nothing is owed right now.')).toBeTruthy();
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('reports a failed load instead of pretending there is nothing owed', async () => {
    harness.mode = 'fail';
    render(<BackordersPage />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Could not load backorders');
    expect(screen.queryByText('Nothing is owed right now.')).toBeNull();
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('renders the rows once they arrive, with no state placeholder left behind', async () => {
    harness.mode = 'rows';
    render(<BackordersPage />);
    expect(await screen.findByText('Electric kettle')).toBeTruthy();
    expect(screen.queryByText('Loading…')).toBeNull();
    expect(screen.queryByText('Nothing is owed right now.')).toBeNull();
  });
});

describe('Channels screen states', () => {
  it('shows its own loading copy while providers and connections load', async () => {
    harness.mode = 'pending';
    render(<ChannelsPage />);
    expect(await screen.findByText(/Loading channels/i)).toBeTruthy();
  });

  it('settles out of the loading state once the requests resolve', async () => {
    // Empty payload rather than rows: this asserts that the sentinel is cleared on
    // settle, which is the failure mode a stuck "Loading…" screen takes.
    harness.mode = 'empty';
    render(<ChannelsPage />);
    await waitFor(() => expect(screen.queryByText(/Loading channels/i)).toBeNull());
  });
});
