import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/app.css';

try {
  const savedTheme = localStorage.getItem('ccd-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
} catch {
  // ignore storage access issues
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
