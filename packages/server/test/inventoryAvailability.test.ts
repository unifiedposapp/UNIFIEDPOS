import { describe, it, expect } from 'vitest';
import {
  AVAILABILITY_EPSILON,
  NON_STOCKED_TYPES,
  computeAvailability,
  isStockTracked,
} from '../src/services/inventoryAvailability.js';

describe('inventoryAvailability (pure)', () => {
  describe('isStockTracked', () => {
    it('tracks physical goods by default', () => {
      expect(isStockTracked('PHYSICAL', true)).toBe(true);
      expect(isStockTracked('physical', true)).toBe(true);
    });

    it('never tracks non-stock types even when the flag says true', () => {
      for (const t of NON_STOCKED_TYPES) expect(isStockTracked(t, true)).toBe(false);
    });

    it('respects an explicit opt-out', () => {
      expect(isStockTracked('PHYSICAL', false)).toBe(false);
    });

    it('treats a missing type as physical', () => {
      expect(isStockTracked(null, true)).toBe(true);
      expect(isStockTracked(undefined, true)).toBe(true);
    });
  });

  describe('computeAvailability', () => {
    it('is available when net stock across locations is positive', () => {
      expect(computeAvailability([{ quantity: 3, reserved: 1 }])).toBe(true);
      expect(computeAvailability([{ quantity: 0, reserved: 0 }, { quantity: 2, reserved: 0 }])).toBe(true);
    });

    it('is unavailable at zero or negative net', () => {
      expect(computeAvailability([])).toBe(false);
      expect(computeAvailability([{ quantity: 0, reserved: 0 }])).toBe(false);
      expect(computeAvailability([{ quantity: 5, reserved: 5 }])).toBe(false);
      expect(computeAvailability([{ quantity: 2, reserved: 4 }])).toBe(false);
    });

    it('sums across locations rather than hiding on one empty site', () => {
      expect(computeAvailability([{ quantity: 0, reserved: 0 }, { quantity: 0, reserved: 0 }])).toBe(false);
      expect(computeAvailability([{ quantity: 0, reserved: 0 }, { quantity: 1, reserved: 0 }])).toBe(true);
    });

    it('honours a small float epsilon for weighed goods', () => {
      // A residue under the epsilon is not sellable; a real fraction is.
      expect(computeAvailability([{ quantity: AVAILABILITY_EPSILON / 2, reserved: 0 }])).toBe(false);
      expect(computeAvailability([{ quantity: 0.15, reserved: 0 }])).toBe(true);
    });

    it('coerces nullish quantity/reserved to zero instead of NaN', () => {
      expect(computeAvailability([{ quantity: null as any, reserved: undefined as any }])).toBe(false);
    });
  });
});
