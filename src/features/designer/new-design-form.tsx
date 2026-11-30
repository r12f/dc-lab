import { useState } from 'react';
import type { Library } from '../../domain/library/library';
import { rackRole, type RackTemplate } from '../../domain/rack/types';
import { ABBR_MAX, abbrFromName, abbrProblem, cleanAbbr } from '../../domain/design/abbr';
import { Button } from '../../ui/button';
import { SelectField, TextField } from '../../ui/fields';

interface Props {
  lib: Library;
  onCreate(name: string, templateId: string, abbr: string): void;
  onCancel(): void;
}

/**
 * Default rack template for `+ New` in Rack Designer: prefers a standard RU IT rack (`network` / `server`),
 * then any RU IT rack, then any IT rack (`rackRole === 'it'`), falling back to `racks[0]` only when no IT rack exists.
 */
export function defaultRackTemplateId(racks: readonly RackTemplate[]): string {
  const stdItRu = racks.find((r) => (r.kind === 'network' || r.kind === 'server') && r.unitSystem === 'RU');
  if (stdItRu) return stdItRu.id;
  const anyItRu = racks.find((r) => rackRole(r.kind) === 'it' && r.unitSystem === 'RU');
  if (anyItRu) return anyItRu.id;
  const anyIt = racks.find((r) => rackRole(r.kind) === 'it');
  if (anyIt) return anyIt.id;
  return racks[0]?.id ?? '';
}

/** Orders IT rack templates before infrastructure sidecar/chiller/power templates while keeping alphabetical order within each group. */
export function orderedRackTemplatesForNewDesign(racks: readonly RackTemplate[]): RackTemplate[] {
  const itRacks = racks.filter((r) => rackRole(r.kind) === 'it');
  const infraRacks = racks.filter((r) => rackRole(r.kind) !== 'it');
  return [...itRacks, ...infraRacks];
}

export function NewDesignForm({ lib, onCreate, onCancel }: Props) {
  const racks = orderedRackTemplatesForNewDesign(lib.racks.items());
  const [name, setName] = useState('New rack design');
  // Follows the name until the user types an abbreviation.
  const [abbr, setAbbr] = useState<string>();
  const [templateId, setTemplateId] = useState(() => defaultRackTemplateId(racks));
  const effective = abbr ?? abbrFromName(name);
  const problem = abbrProblem(effective);
  return (
    <div className="card">
      <div className="row2">
        <TextField label="Name" value={name} onChange={setName} />
        <TextField label={`Abbreviation (≤ ${ABBR_MAX})`} value={effective} onChange={(t) => setAbbr(cleanAbbr(t))} />
      </div>
      {problem && <p className="error">{problem}</p>}
      <SelectField label="Rack template" value={templateId}
        options={racks.map((r) => ({ value: r.id, label: r.name }))} onChange={setTemplateId} />
      <div className="row2">
        <Button variant="primary" disabled={!templateId || !!problem} onClick={() => onCreate(name, templateId, effective)}>Create</Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
