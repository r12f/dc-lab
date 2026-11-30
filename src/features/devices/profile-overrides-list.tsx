import type { BreakoutProfile } from '../../domain/device/types';
import { speedLabel } from '../../domain/device/breakout';
import type { Library } from '../../domain/library/library';

/** Compact list of per-port overrides in a profile; click to select the port. */
export function ProfileOverridesList({
  lib,
  profile,
  onSelect,
  onRemove,
}: {
  lib: Library;
  profile: BreakoutProfile;
  onSelect(ref: string): void;
  onRemove?(ref: string): void;
}) {
  const entries = Object.entries(profile.overrides);
  if (entries.length === 0) return null;
  return (
    <details className="card" open>
      <summary>{`Port overrides (${entries.length})`}</summary>
      <table className="table">
        <tbody>
          {entries.map(([ref, s]) => (
            <tr key={ref} onClick={() => onSelect(ref)} style={{ cursor: 'pointer' }}>
              <td>{ref}</td>
              <td>{s.mode ? speedLabel(s.mode) : ''}</td>
              <td>{s.reach ?? ''}</td>
              <td>{s.opticId === '' ? 'no optic' : lib.optics.get(s.opticId)?.name ?? ''}</td>
              <td>{s.cableId === '' ? 'no cable' : lib.cableMedia.get(s.cableId)?.name ?? ''}</td>
              {onRemove && (
                <td style={{ width: 24, textAlign: 'right' }}>
                  <button
                    type="button"
                    className="link"
                    aria-label={`Clear override for ${ref}`}
                    title={`Clear override for ${ref}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(ref);
                    }}
                  >
                    ✕
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}
