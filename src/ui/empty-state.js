export function createEmptyState(document, title, description, { tag = 'div', compact = false } = {}) {
    const empty = document.createElement(tag);
    empty.className = `ui-empty-state${compact ? ' ui-empty-state--compact' : ''}`;
    const heading = document.createElement('strong');
    const text = document.createElement('p');
    heading.textContent = title;
    empty.append(heading);
    if (description) {
      text.textContent = description;
      empty.append(text);
    }
    return empty;
  }
