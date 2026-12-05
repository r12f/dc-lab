import type { ViewRotation } from '../../domain/layout/types';
import { labelTransform, northCompassTransform } from '../../domain/layout/view-rotation';
import { paint } from '../../theme/paint';

interface Props {
  x: number;
  y: number;
  rotation: ViewRotation;
  scale?: number;
}

/** North compass arrow rotated clockwise by `rotation` to match the plan, with an upright `N` caption. */
export function NorthCompass({ x, y, rotation, scale }: Props) {
  return (
    <g data-north-compass="" transform={northCompassTransform(rotation, x, y, scale)}>
      <path d="M0,-200 L90,60 L0,10 L-90,60 Z" fill={paint.ink} />
      <text
        y={230}
        fontSize={200}
        textAnchor="middle"
        fill={paint.inkMuted}
        transform={labelTransform(rotation, 0, 160, 'upright')}
      >
        N
      </text>
    </g>
  );
}
