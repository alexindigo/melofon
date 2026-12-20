import { render } from '@solidjs/web';
import { App } from './ui/App.tsx';

function mountApp() {
  const root = document.getElementById('app');
  if (!root) throw new Error('Melofon mount element is missing');
  render(() => <App />, root);
}

mountApp();
