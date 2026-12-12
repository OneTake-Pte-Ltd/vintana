// Shown where a feature needs the relay (assistant, statements, ProfitWell, live balances, subscription syncs)
// and this company's database has no relay address yet.
export default {
  name: 'NoRelayNote',
  template: `
    <p class="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2">
      No relay is set up for this company yet.
      <router-link to="/settings?section=assistant" class="font-medium underline">Add its address in Settings &gt; Assistant</router-link>.
    </p>
  `,
};
