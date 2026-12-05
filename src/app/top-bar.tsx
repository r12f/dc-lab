import { useMaximize } from '../state/maximize';
import { useAppStore } from '../state/store';
import { BrandLogo } from './brand-logo';
import { MODULE_GROUPS } from './modules';
import { ProjectMenuControls, ProjectMenuDialogs } from './project-menu';
import { ThemePicker } from './theme-picker';
import { useProjectFile } from './use-project-file';

export function TopBar({ hidden }: { hidden?: boolean } = {}) {
  const tab = useAppStore((s) => s.tab);
  const setTab = useAppStore((s) => s.setTab);
  const maximized = useMaximize((s) => s.maximized);
  const pf = useProjectFile();
  const isHidden = hidden ?? maximized;
  return (
    <>
      <header className="topbar" hidden={isHidden}>
        <BrandLogo />
        <nav className="tabs" aria-label="Modules">
          {MODULE_GROUPS.map((g) => {
            const labelId = `tab-level-${g.level.toLowerCase()}`;
            const hasActive = g.modules.some((m) => m.id === tab);
            return (
              <div
                key={g.level}
                role="group"
                aria-labelledby={labelId}
                className={hasActive ? 'tab-group has-active' : 'tab-group'}
              >
                <span id={labelId} className="tab-level" title={g.title}>
                  {g.level}
                </span>
                {g.modules.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className={m.id === tab ? 'active' : ''}
                    aria-current={m.id === tab ? 'page' : undefined}
                    onClick={() => setTab(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            );
          })}
        </nav>
        <div className="spacer" />
        <ProjectMenuControls pf={pf} />
        <ThemePicker />
      </header>
      <ProjectMenuDialogs pf={pf} />
    </>
  );
}
