import { describe, expect, it, vi } from 'vitest';
import { WarningList } from './stat-grid';

describe('WarningList', () => {
  it('assigns unique React keys when identical warning strings repeat', () => {
    const dupWarnings = [
      'PDU: feeds 1.4 kW but max is 1 kW',
      'PDU: feeds 1.4 kW but max is 1 kW',
    ];
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const ulElement = WarningList({ warnings: dupWarnings }) as unknown as {
        props: { children: { key: string }[] };
      };
      const keys = ulElement.props.children.map((child) => child.key);
      expect(new Set(keys).size).toBe(dupWarnings.length);
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      errSpy.mockRestore();
    }
  });
});
