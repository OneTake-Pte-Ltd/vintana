// The pencil shown beside an item's name while its row is hovered or focused: a hint that clicking the row opens
// the item's form. The row needs the `group` class (see CLAUDE.md, "Lists and tables").
export default {
  name: 'EditHint',
  template: `
    <svg class="inline-block w-3.5 h-3.5 ml-1.5 -mt-0.5 shrink-0 text-gray-400 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
      viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M21.17 6.81a2.83 2.83 0 0 0-4-4L3.84 16.17a2 2 0 0 0-.5.83l-1.32 4.35a.5.5 0 0 0 .62.62l4.35-1.32a2 2 0 0 0 .83-.5z"/><path d="m15 5 4 4"/>
    </svg>
  `,
};
