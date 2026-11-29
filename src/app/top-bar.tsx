import { useAppStore } from '../state/store';
import { MODULE_GROUPS } from './modules';
import { ProjectMenu } from './project-menu';
import { ThemePicker } from './theme-picker';

export function TopBar() {
  const tab = useAppStore((s) => s.tab);
  const setTab = useAppStore((s) => s.setTab);
  return (
    <header className="topbar">
      <div className="brand">DC Lab</div>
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
      <ProjectMenu />
      <ThemePicker />
    </header>
  );
}
