// Standalone preview of the dashboard tab, for review without running the
// whole app or connecting anything. Loads the labeled synthetic demo only.
// Built by `npm run build:dashboard-preview` into one self-contained HTML file.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import Preview from './PreviewShell.jsx';

createRoot(document.getElementById('root')).render(<StrictMode><Preview /></StrictMode>);
