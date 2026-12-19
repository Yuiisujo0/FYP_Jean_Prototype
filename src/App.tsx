import { lazy, useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AppShell } from './layout/AppShell';
import { DashboardPage } from './pages/dashboard/DashboardPage';
import { WorkspaceProvider } from './state/WorkspaceContext';

/*
 * The Overview is in the first download, because the site opens on it. Every other page is its own file, fetched the first
 * time it is needed (the editor alone carries the canvas library and the Excel writer). `prefetchPages` asks for all of them
 * once the browser is idle after the first screen, so moving between pages stays instant.
 */
const pages = {
  generate: () => import('./pages/generate/GeneratePage').then(m => ({ default: m.GeneratePage })),
  workflows: () => import('./pages/workflows/WorkflowsPage').then(m => ({ default: m.WorkflowsPage })),
  editor: () => import('./features/editor/EditorPage').then(m => ({ default: m.EditorPage })),
  knowledge: () => import('./pages/knowledge/KnowledgePage').then(m => ({ default: m.KnowledgePage })),
  settings: () => import('./pages/settings/SettingsPage').then(m => ({ default: m.SettingsPage })),
  profile: () => import('./pages/profile/ProfilePage').then(m => ({ default: m.ProfilePage })),
};

const GeneratePage = lazy(pages.generate);
const WorkflowsPage = lazy(pages.workflows);
const EditorPage = lazy(pages.editor);
const KnowledgePage = lazy(pages.knowledge);
const SettingsPage = lazy(pages.settings);
const ProfilePage = lazy(pages.profile);

/** Fetches every page's code in the background. A failure is ignored: the page is fetched again when it is opened. */
const prefetchPages = () => { for (const load of Object.values(pages)) void load().catch(() => {}); };

export function App() {
  useEffect(() => {
    // After the first screen has been drawn and the browser has nothing else to do (a timer where idle callbacks are missing).
    if ('requestIdleCallback' in window) {
      const id = window.requestIdleCallback(prefetchPages, { timeout: 4000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = setTimeout(prefetchPages, 1500);
    return () => clearTimeout(id);
  }, []);

  return (
    <WorkspaceProvider>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<DashboardPage />} />
          <Route path="generate" element={<GeneratePage />} />
          <Route path="workflows" element={<WorkflowsPage />} />
          <Route path="editor/:id" element={<EditorPage />} />
          <Route path="knowledge" element={<KnowledgePage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="profile" element={<ProfilePage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </WorkspaceProvider>
  );
}
