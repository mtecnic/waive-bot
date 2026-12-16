// First, before any module that holds a schema is evaluated: see zodConfig.ts.
import './zodConfig';
// The tokens and ground rules come before any page's own stylesheet, so a page can build on them and, where it
// has to, say otherwise.
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';

const root = document.getElementById('root');
if (root === null) throw new Error('index.html has no #root element');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
