/* Reuse localized table headings when presenting the same rows as mobile cards. */
((root) => {
  'use strict';
  function labelTable(table) {
    const headers = Array.from(table.tHead?.rows[0]?.cells || []).filter(cell => !cell.hidden);
    if (!headers.length) return;
    // Explicit roles retain table semantics when CSS changes the visual layout.
    table.setAttribute('role', 'table');
    table.tHead.setAttribute('role', 'rowgroup');
    table.tHead.rows[0].setAttribute('role', 'row');
    for (const header of headers) header.setAttribute('role', 'columnheader');
    for (const body of table.tBodies) {
      body.setAttribute('role', 'rowgroup');
      for (const row of body.rows) {
        row.setAttribute('role', 'row');
        const cells = Array.from(row.cells).filter(cell => !cell.hidden);
        for (const [index, cell] of cells.entries()) {
          cell.setAttribute('role', 'cell');
          // A colspan empty state has no corresponding individual metric.
          cell.dataset.label = cell.colSpan > 1 ? '' : headers[index]?.textContent.trim() || '';
        }
      }
    }
    table.classList.add('mobile-cards');
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { labelTable };
  if (!root.document) return;
  for (const table of root.document.querySelectorAll('[data-mobile-cards]')) {
    labelTable(table);
    // Observe row replacements, translations, and BB/currency column changes.
    // Our own roles and labels are deliberately outside the attribute filter.
    const observer = new root.MutationObserver(() => labelTable(table));
    observer.observe(table, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ['hidden'] });
  }
  // On a phone the header tabs scroll sideways: centre the current one.
  const nav = root.document.querySelector('header nav');
  const current = nav?.querySelector('[aria-current="page"]');
  if (nav && current && nav.scrollWidth > nav.clientWidth) {
    const offset = current.getBoundingClientRect().left - nav.getBoundingClientRect().left + nav.scrollLeft;
    nav.scrollLeft = Math.max(0, offset - (nav.clientWidth - current.offsetWidth) / 2);
  }
})(globalThis);
