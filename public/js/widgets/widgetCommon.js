export function showError(container, error) {
  const message = document.createElement('p');
  message.className = 'page-error';
  message.textContent = error.message;
  container.append(message);
}

export function card(container, title) {
  const section = document.createElement('section');
  section.className = 'page-card';
  const heading = document.createElement('h2');
  heading.textContent = title;
  section.append(heading);
  container.append(section);
  return section;
}
