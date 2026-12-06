import { useId } from 'react';
import { APP_BUILD_INFO, formatBuildTooltip } from './build-info';

const WORDMARK_DC_PATHS = [
  {
    transform: 'translate(0.00 86.00) scale(0.06600 -0.06600)',
    d: 'M270 -14Q211 -14 159.5 15.5Q108 45 77.0 102.0Q46 159 46 240V256Q46 337 77.0 394.0Q108 451 159.0 480.5Q210 510 270 510Q338 510 373.0 487.5Q408 465 424 439H442V700H568V0H444V60H426Q409 32 373.5 9.0Q338 -14 270 -14ZM308 96Q366 96 405.0 133.5Q444 171 444 243V253Q444 325 405.5 362.5Q367 400 308 400Q250 400 211.0 362.5Q172 325 172 253V243Q172 171 211.0 133.5Q250 96 308 96Z',
  },
  {
    transform: 'translate(43.11 86.00) scale(0.06600 -0.06600)',
    d: 'M303 -14Q231 -14 172.5 16.0Q114 46 80.0 103.0Q46 160 46 241V255Q46 336 80.0 393.0Q114 450 172.5 480.0Q231 510 303 510Q374 510 425.0 485.0Q476 460 507.5 416.5Q539 373 549 318L427 292Q421 337 392.0 367.5Q363 398 306 398Q249 398 210.5 361.0Q172 324 172 253V243Q172 173 210.5 135.5Q249 98 306 98Q363 98 392.5 127.5Q422 157 430 205L552 176Q539 123 507.5 79.5Q476 36 425.0 11.0Q374 -14 303 -14Z',
  },
] as const;

const WORDMARK_LAB_PATHS = [
  {
    transform: 'translate(84.78 86.00) scale(0.06600 -0.06600)',
    d: 'M76 0V700H179V0Z',
  },
  {
    transform: 'translate(102.68 86.00) scale(0.06600 -0.06600)',
    d: 'M229 -14Q176 -14 134.5 4.0Q93 22 68.5 57.0Q44 92 44 142Q44 217 97.5 255.5Q151 294 232 294H382V326Q382 368 356.0 394.5Q330 421 276 421Q223 421 195.0 396.0Q167 371 158 331L62 362Q74 401 100.5 434.0Q127 467 170.5 487.0Q214 507 277 507Q373 507 428.0 458.0Q483 409 483 319V116Q483 86 511 86H553V0H476Q442 0 420.0 18.0Q398 36 398 67V70H382Q374 54 358.0 34.5Q342 15 311.0 0.5Q280 -14 229 -14ZM244 71Q305 71 343.5 106.5Q382 142 382 204V214H238Q197 214 172.0 196.5Q147 179 147 145Q147 111 173.0 91.0Q199 71 244 71Z',
  },
  {
    transform: 'translate(141.76 86.00) scale(0.06600 -0.06600)',
    d: 'M361 -14Q289 -14 250.5 12.0Q212 38 193 70H177V0H76V700H179V426H195Q212 456 250.5 481.5Q289 507 361 507Q423 507 474.5 476.5Q526 446 557.5 389.5Q589 333 589 254V239Q589 159 557.5 102.5Q526 46 474.0 16.0Q422 -14 361 -14ZM331 76Q398 76 441.5 119.0Q485 162 485 242V251Q485 330 441.5 373.0Q398 416 331 416Q264 416 221.0 373.0Q178 330 178 251V242Q178 162 221.5 119.0Q265 76 331 76Z',
  },
] as const;

export function BrandLogo({
  version = APP_BUILD_INFO.version,
  commit = APP_BUILD_INFO.commit,
}: { version?: string; commit?: string } = {}) {
  const gradId = `dclab-brand-grad-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const tooltip = formatBuildTooltip(version, commit);
  return (
    <div className="brand" role="img" aria-label="DC Lab" title={tooltip}>
      <svg
        className="brand-mark"
        viewBox="0 0 128 128"
        width={24}
        height={24}
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="128" x2="128" y2="0" gradientUnits="userSpaceOnUse">
            <stop offset="0" stopColor="#3B82F6" />
            <stop offset="1" stopColor="#1E40AF" />
          </linearGradient>
        </defs>
        <rect x="2" y="2" width="124" height="124" rx="30" fill={`url(#${gradId})`} />
        <rect x="33" y="34" width="16" height="60" rx="4" fill="#FFFFFF" fillOpacity="0.7" />
        <rect x="56" y="34" width="16" height="60" rx="4" fill="#FFFFFF" fillOpacity="0.85" />
        <rect x="79" y="34" width="16" height="60" rx="4" fill="#FFFFFF" fillOpacity="1.0" />
      </svg>
      <svg
        className="brand-wordmark"
        viewBox="0.0 36.8 183.8 53.2"
        width={62}
        height={18}
        aria-hidden="true"
        focusable="false"
      >
        {WORDMARK_DC_PATHS.map((p, i) => (
          <path key={`dc-${i}`} transform={p.transform} d={p.d} fill="currentColor" />
        ))}
        {WORDMARK_LAB_PATHS.map((p, i) => (
          <path key={`lab-${i}`} transform={p.transform} d={p.d} fill="var(--accent, #2563EB)" />
        ))}
      </svg>
    </div>
  );
}
