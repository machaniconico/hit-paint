import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { installBrowserCapabilities } from './browser-bootstrap';
import './styles/app.css';

installBrowserCapabilities();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
