const status = document.querySelector('#plan-status');

async function showSandbox() {
  try {
    const response = await fetch('api/paypal', { cache: 'no-store' });
    if (!response.ok) return;
    const { sandboxPlans } = await response.json();
    if (!Array.isArray(sandboxPlans) || !sandboxPlans.length) return;

    status.textContent = 'PayPal sandbox checkout is open. Use a sandbox buyer account. No real money is charged.';
    for (const form of document.querySelectorAll('form[data-plan]')) {
      if (!sandboxPlans.includes(form.dataset.plan)) continue;
      form.hidden = false;
      form.nextElementSibling.hidden = true;
      form.addEventListener('submit', (event) => {
        const button = form.querySelector('button');
        if (button.disabled) event.preventDefault();
        button.disabled = true;
      });
      window.addEventListener('pageshow', () => {
        form.querySelector('button').disabled = false;
      });
    }

    const result = new URL(location.href).searchParams.get('checkout');
    const messages = {
      active: 'PayPal confirmed an active sandbox subscription. UAS access did not change.',
      pending: 'PayPal has yet to confirm an active sandbox subscription. Check the seller dashboard.',
      cancelled: 'You returned without completing the sandbox checkout.',
      unavailable: 'Sandbox checkout could not start. Try again later.',
    };
    if (Object.hasOwn(messages, result)) status.textContent = messages[result];
  } catch {
    // The plans and download link work on static hosts without a checkout server.
  }
}

showSandbox();
