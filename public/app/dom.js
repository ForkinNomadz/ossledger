// @ts-check
/**
 * DOM helpers.
 *
 * Every piece of text in this interface goes through `text()` or an element's
 * `textContent`. Nothing builds markup from a string: pull-request titles, repository
 * names and logins are hostile input, and the rule is that they are always text - in a
 * cell, in a heading, in a `title` attribute, and in the drawer.
 *
 * The consequence is that this module has no `innerHTML` and no `insertAdjacentHTML`,
 * and tests/node/m2u-client.test.ts fails the build if one appears anywhere in the
 * client sources.
 */

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * A text node, so a caller can mix text and elements inside one parent.
 * @param {string} text
 * @returns {Text}
 */
export function text(text) {
  return document.createTextNode(text);
}

/**
 * @param {string} tag
 * @param {Record<string, string>} attrs
 * @param {(Node | string)[]} children
 * @returns {HTMLElement}
 */
export function node(tag, attrs, children) {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  append(element, children);
  return element;
}

/**
 * @param {HTMLElement} parent
 * @param {(Node | string | null | undefined)[]} children
 */
export function append(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined) continue;
    parent.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return parent;
}

/**
 * @param {HTMLElement} parent
 * @returns {HTMLElement}
 */
export function clear(parent) {
  parent.replaceChildren();
  return parent;
}

/**
 * A labelled value block, the reference's .kv.
 * @param {{ label: string, value: string }[]} rows
 * @param {string} [className]
 * @returns {HTMLElement}
 */
export function kv(rows, className) {
  const list = el("dl", className ? `kv ${className}` : "kv");
  for (const row of rows) {
    const pair = el("div");
    append(pair, [el("dt", undefined, row.label), el("dd", undefined, row.value)]);
    list.appendChild(pair);
  }
  return list;
}

/**
 * One body row. Each cell carries its column's label as `data-label` when the column has one,
 * so a stacked phone table (FIX-PAGES FP-1) can show the label beside its value: the cell holds
 * a label of its own on a narrow screen and the row is still readable without the head row.
 * @param {(string | Node | { node: Node, className?: string } | null)[]} cells
 * @param {string[]} [labels]  the column labels, by position
 * @returns {HTMLElement}
 */
export function tableRow(cells, labels = []) {
  const tr = el("tr");
  cells.forEach((cell, index) => {
    const label = labels[index] ?? "";
    /** @type {HTMLElement} */
    let td;
    if (cell === null) {
      td = el("td");
    } else if (typeof cell === "string") {
      td = el("td", undefined, cell);
    } else if (cell instanceof Node) {
      td = el("td");
      td.appendChild(cell);
    } else {
      td = el("td", cell.className);
      td.appendChild(cell.node);
    }
    if (label !== "") td.setAttribute("data-label", label);
    tr.appendChild(td);
  });
  return tr;
}

/**
 * A table with a head row and body rows. Cells are strings or nodes; a cell may carry
 * a class (numeric right-alignment, an actions cell).
 * @param {string[]} head
 * @param {(string | Node | { node: Node, className?: string } | null)[][]} rows
 * @param {{ className?: string, headClassName?: string[] }} [options]
 * @returns {HTMLElement}
 */
export function table(head, rows, options = {}) {
  const element = el("table", options.className);
  if (head.length > 0) {
    const headRow = el("tr");
    head.forEach((label, index) => {
      const cell = el("th", options.headClassName?.[index], label);
      headRow.appendChild(cell);
    });
    const thead = el("thead");
    thead.appendChild(headRow);
    element.appendChild(thead);
  }
  const tbody = el("tbody");
  for (const row of rows) tbody.appendChild(tableRow(row, head));
  element.appendChild(tbody);
  return element;
}

/**
 * An empty-state paragraph.
 * @param {string} message
 * @returns {HTMLElement}
 */
export function empty(message) {
  return el("p", "empty", message);
}

/**
 * A figure element: the text is exactly what the API sent, and `data-figure` names the
 * path it came from so the browser check can compare the page with the API payload
 * field by field.
 * @param {string} tag
 * @param {string | undefined} className
 * @param {string} figure
 * @param {string} display
 * @returns {HTMLElement}
 */
export function figure(tag, className, figure, display) {
  const element = el(tag, className, display);
  element.setAttribute("data-figure", figure);
  return element;
}

/**
 * A <button type="button">. The type is set explicitly rather than left to the browser: a
 * button without it submits the form it is in, and this interface has no forms it wants
 * submitted.
 * @param {string} [label]
 * @param {string} [className]
 * @returns {HTMLButtonElement}
 */
export function buttonOf(label, className) {
  const element = /** @type {HTMLButtonElement} */ (el("button", className, label));
  element.type = "button";
  return element;
}

/**
 * A bar whose width is a percentage the server computed.
 * @param {number} percent
 * @param {string} [className]
 * @returns {HTMLElement}
 */
export function bar(percent, className) {
  const element = el("span", className ?? "bar");
  element.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  return element;
}
