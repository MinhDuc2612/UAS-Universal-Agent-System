import { TooltipProvider } from '@/components/ui/tooltip';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { I18nProvider } from './i18n';
import { Notch } from './views/Notch';
import './styles.css';

const container = document.getElementById('root');
if (container === null) throw new Error('Root container #root not found');
createRoot(container).render(
  <I18nProvider>
    <TooltipProvider>{window.location.pathname === '/notch' ? <Notch /> : <App />}</TooltipProvider>
  </I18nProvider>
);
