import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App } from './app.js';
import { getAdminBasePath } from './base-path.js';
import './styles.css';
import './dashboard.css';

const basePath = getAdminBasePath();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter {...(basePath ? { basename: basePath } : {})}>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
