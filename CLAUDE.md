# Vintana

Financial planning app for OneTake AI: expenses, payroll, revenue, cash, P&L, funding, bank statements and cards, with scenarios.

## How the code is organised

* No build step. `index.html` loads Vue 3, Vue Router, Tailwind (Play CDN), Chart.js and Lucide from CDNs; the app is plain ES modules.
* `js/app.js`: routes, app-wide state (scenario, date range, settings, cards) passed down with `provide`/`inject`, global components.
* `js/views/*.js`: one file per page. Templates are template strings in the component.
* `components/*.js`: shared components (`AppModal`, `SortTh`, `EditHint`, `SearchInput`, `InlineEdit`, `ExpenseModal`, `EmployeeModal`...).
* `js/*.js`: data and logic (`db.js` talks to the database, `schema.js` holds the tables, `expenses.js`, `cards.js`, `budget.js`...).
* The database is libSQL, reached over its HTTP API from the browser. Amounts are stored in cents (integers). Months are `YYYY-MM` text.
* One deployment serves several companies: each has its own database (chosen at login) and its own relay (`edge-scripts/assistant-relay.ts`, one Bunny Edge Script per company, its address saved in Settings > Assistant). The code names no company's domain or relay address; something stored in the browser that belongs to one company's data uses `perDatabaseKey()` (`js/db.js`).
* A comment at the top of each file says what it is for; comments explain why, not what.

## Dependencies

* Never add an external library, CDN script or service without asking first.
* Fonts come from Bunny Fonts (`fonts.bunny.net`), never Google Fonts.
* Every CDN script names an exact version (`chart.js@4.6.1`), never `latest` or a bare package name, so an update can't break the app overnight.

## Database

* Schema changes only add tables, nullable columns (or columns with a default) and rows; existing data is never changed.
* New tables and columns go in `ADDED_TABLES` and `ADDED_COLUMNS` in `js/schema.js` (and the table's `CREATE TABLE` in `DDL`); they are applied automatically on load. A new table also goes in `resetAllData()`.
* Pages keep working on a database a read-only token can't upgrade: reads of new tables or columns are wrapped in `try`/`catch`.

## Page conventions

### Layout

* The page title (`<h1 class="text-2xl font-bold text-gray-900">`) is on the left; the main action ("+ Add expense") is the indigo button on the right.
* The page title is the same as the item's name in the menu (`components/Sidebar.js`).
* While a page loads it shows "Loading..."; an empty list shows a short sentence saying what would be there, inside the table area.
* Content sits in white cards: `bg-white rounded-xl border border-gray-200`.

### Lists and tables

* **Clicking a row opens the item's edit form**: `ExpenseModal` for an expense, `EmployeeModal` for an employee, and so on. This applies wherever the item is listed, not only on its own page (an expense listed on the Cards page opens `ExpenseModal`).
  * The row has `group cursor-pointer hover:bg-gray-50` and `@click` opening the form. There is no "Edit" link; an Actions column keeps only the other actions (Delete), and goes away when nothing else is in it.
  * The item's name is a `<button>` that opens the same form (for the keyboard, with `aria-label="Edit <name>"`), followed by `<edit-hint/>`: a pencil shown while the row is hovered or focused, so it is clear the row can be edited.
  * Controls inside the row (checkboxes, buttons, selects, `<inline-edit>`) stop the click (`@click.stop`, on the control or its cell) so they don't open the form.
* **Every table is sortable** by clicking its column headers: use `useSort()` from `js/sort.js` and `<sort-th>` for each header. The sort is remembered per table in the browser. Empty values go last in both directions.
  * Amount columns sort largest first on the first click: `<sort-th ... amount>`. Other columns sort A to Z, oldest first, smallest first.
* A list long enough to scroll has a search field (`<search-input>`), and filters where they help (category, department, account...).
* Wide tables scroll sideways on phones (`overflow-x-auto`), and the first column (the item's name) stays visible (`sticky-col`).
* A table of amounts has a total row at the bottom (`<tfoot>`), for what is shown after search and filters.
* Selecting several rows (checkboxes) shows a bar above the table with the selection count, the actions for the selection, and "Clear".
* Values that are quick to change (category, recurrence, card...) are edited in place with `<inline-edit>`.

### Search fields

* Always use `<search-input>`: it has a clear (x) button once text is typed, and Escape clears it.

### Forms and dialogs

* Every form or dialog uses `<app-modal>`: Escape and a click outside close it, focus moves to its first field.
* The actions are at the bottom right: "Cancel", then the main action (indigo; red for a delete).
* Fields have visible labels (`<label for>` or `aria-label`); required fields end with `*`.

### Deleting and confirming

* Ask before deleting, or before any change that can't be undone, with the app's own dialog: `const ok = await inject('confirm')({ title, message, confirmLabel })`. Never the browser's `confirm()`, `alert()` or `prompt()`: a question that needs a typed answer (a new department's name) is a small `<app-modal>` form.
* Say what will be lost or what happens to linked data ("Its 3 expenses will have no card").

### Feedback

* Every save, delete or failure shows a toast: `inject('toast')(message, 'success' | 'error')`. Error toasts include the error message ("Save failed: ...").
* Reminders that need action (a month not closed, a card expiring) are an amber banner at the top of every page, with a link to the page where it is fixed.

### Money, numbers and dates

* Amounts are shown with `formatCents()` (`js/utils.js`) in the reporting currency; negative amounts are in parentheses.
* Amounts are right-aligned with `tabular-nums` so the digits line up.
* Every figure must also hide in confidential mode: see "Confidential mode" below.
* Months are shown with `monthLabel()` ("Jan '26") or `monthLabelFull()` ("January 2026"); picked with `<month-picker>`.

### Confidential mode

The eye in the top bar hides the company's figures behind "****" so the app can be shown to someone. It is remembered in the browser, and a dark bar at the bottom says it is on. Everything lives in `js/confidential.js`. Every new page, component or figure must use these tools; nothing else hides a figure.

| To show | Use | In confidential mode |
|---|---|---|
| An amount | `formatCents(cents, currency)` (`js/utils.js`) | "€ ****": the currency stays, the figure and its sign go |
| A runway | `formatRunway(r)` (`js/charges.js`) | `{ value: '****', unit }` |
| A business count (customers, subscribers, sales) | `formatCount(n)` | "****" |
| Free text that may hold figures (an AI answer, a message) | `maskText(text)` | amounts, numbers of 3 digits or more and counted things ("45 days") become "****" |
| An amount field in a form | `v-amount` on the `<input>`, after `v-model` (also on `:value` inputs; `<formula-input>` already has it) | shows "****", read-only; an empty field stays empty; saving keeps the real value |
| A chart | nothing to do: every `new Chart(...)` goes through the mask | no value axis labels, "****" in tooltips; the shapes stay |
| Anything else that gives a figure away (a bar's length, a date when cash runs out, a red/green colour for a sign) | `confidential.value` and `MASK` | hide it or show `MASK` yourself |

* Never build a figure with `toFixed()`, `toLocaleString()` or `/ 100` for the screen: it won't be hidden. Use the helpers above.
* `formatCentsPlain()` ignores the mode. Use it only for what never reaches the screen (what the assistant is told).
* The page is rebuilt when the mode changes (the `<router-view>` key in `index.html`), so text computed once at load (a toast, a chart, a description) is redrawn with the mode. Open forms close.
* CSV exports and other downloaded files are not affected.
* Check a new page with the mode on: no figure, total, count, runway or chart value should be readable.

### Charts

* Charts go in `<chart-wrapper>` / `<chart-frame>`, which can be expanded to full size.
* A line chart split by category offers a Total/Stacked toggle (`<chart-mode-toggle>`).

### Remembered choices

* Choices about how a page is shown (sort order, chart mode, a collapsed menu group) are remembered in the browser: `persistentRef()` (`js/miniCharts.js`), `useSort()`, or `localStorage` wrapped in `try`/`catch`. The page works the same when storage is unavailable.

### Icons

* Lucide icons: `<i data-lucide="name">`. Lucide replaces the element, so wrap an icon shown with `v-if` in a `<span>`, and call `lucide.createIcons()` after new icons render.

## Writing

* Labels, buttons and headings are in sentence case: "Start month", "Add expense", not "Start Month".
* Page names are proper names and keep their capitals wherever they appear: "Cash Calendar", "Bank Statements", "Profit & Loss" ("Open the Cash Calendar").
* Write in plain, short sentences that say what happens ("Expenses with no card"), without jargon.
* Never use em dashes; use a semicolon, a colon or a comma instead.
* Say "OneTake AI" for the company and "OneTake" for the product.
* In emails, the first name is written `{{ user.first_name | capitalize }}`.

## Before you finish a change

* Check the page in a browser (Playwright is installed), on a wide screen and a phone-sized one.
* Check new pages and changes against the conventions above.
