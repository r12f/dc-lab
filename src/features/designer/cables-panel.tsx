import type { Library } from '../../domain/library/library';
import type { CableRun, RackDesign } from '../../domain/design/types';
import { endpointLabel } from '../../domain/design/connectors';
import { designIssues } from '../../domain/design/issues';
import { expandPlacements, isUnmountedPlacementInstance } from '../../domain/design/placement';
import { Button } from '../../ui/button';
import { Section } from '../../ui/fields';
import type { DesignEditor } from './use-design-editor';
import { CableEditor } from './cable-editor';

interface Props {
  lib: Library;
  design: RackDesign;
  editor: DesignEditor;
  selectedId?: string;
  onSelect(id: string | undefined): void;
  /** Device selected on the canvas; used as the A end of a new run. */
  startPlacementId?: string;
}

function runTitle(design: RackDesign, c: CableRun): string {
  const list = (eps: CableRun['from']) => eps.map((t) => endpointLabel(design, t)).join(', ') || '—';
  return `${list(c.from)} → ${list(c.to)} · ${c.route}`;
}

/** In-rack cable runs, connector to connector; breakout cables have several B ends. */
export function CablesPanel({ lib, design, editor, selectedId, onSelect, startPlacementId }: Props) {
  const hasRack = Boolean(lib.racks.get(design.templateId));
  const expanded = expandPlacements(lib, design);
  const mountedPlacements = hasRack
    ? expanded.filter((p) => !isUnmountedPlacementInstance(lib, design, p.id))
    : expanded;
  const issues = designIssues(lib, design).cables;
  const media = lib.cableMedia.items();
  const add = () => {
    const from = mountedPlacements.find((p) => p.id === startPlacementId) ?? mountedPlacements[0];
    const to = mountedPlacements.find((p) => p.id !== from?.id) ?? from;
    if (!from || !to) return;
    const id = editor.addCable({
      from: [{ placementId: from.id, portRef: '' }], to: [{ placementId: to.id, portRef: '' }],
      route: 'left', mediaId: media[0]?.id ?? '', quantity: 1,
    });
    onSelect(id);
  };
  return (
    <Section title="In-rack cables" actions={<Button onClick={add} disabled={mountedPlacements.length === 0}>+ Cable</Button>}>
      {design.cables.length === 0 && <p className="muted">No cables yet. Add a run, then pick its A and B connectors and side.</p>}
      {design.cables.map((c) => (
        <details key={c.id} className="card" open={c.id === selectedId}
          onToggle={(e) => {
            if ((e.currentTarget as HTMLDetailsElement).open) {
              if (c.id !== selectedId) onSelect(c.id);
            } else if (c.id === selectedId) {
              onSelect(undefined);
            }
          }}>
          <summary>
            <span className="swatch" style={{ background: lib.cableMedia.get(c.mediaId)?.color, display: 'inline-block', marginRight: 6 }} />
            {`${runTitle(design, c)} · ×${c.quantity}${issues.has(c.id) ? ' ⚠' : ''}`}
          </summary>
          {/* Only the open run builds its editor: hundreds of closed runs stay cheap. */}
          {c.id === selectedId && (
            <>
              <CableEditor lib={lib} design={design} editor={editor} c={c} />
              <Button variant="danger" onClick={() => { editor.removeCable(c.id); onSelect(undefined); }}>Remove</Button>
            </>
          )}
        </details>
      ))}
    </Section>
  );
}
