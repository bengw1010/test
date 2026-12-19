(() => {
  const feed = document.getElementById('liveFeed');
  const addButton = document.getElementById('liveUpdateBtn');
  if (!feed || !addButton) return;

  const headlines = [
    {
      title: 'The morning crowd arrives.',
      body: 'The café opens its shutters and the queue begins to form.',
    },
    {
      title: 'A new chapter is shelved.',
      body: 'The librarian adds three fresh titles to the front table.',
    },
    {
      title: 'The market opens its gates.',
      body: 'Farmers lay out the first crates of the season.',
    },
  ];

  let headlineIndex = 0;
  let added = 0;

  function addHeadline() {
    const item = headlines[headlineIndex % headlines.length];
    headlineIndex += 1;

    const article = document.createElement('article');
    article.className = 'live-item';
    article.dataset.liveAdded = 'true';

    const time = document.createElement('span');
    time.className = 'live-time';
    time.textContent = 'Just now';

    const title = document.createElement('h3');
    title.textContent = item.title;

    const body = document.createElement('p');
    body.textContent = item.body;

    article.append(time, title, body);
    feed.prepend(article);

    while (feed.children.length > 3) {
      feed.lastElementChild?.remove();
    }

    added += 1;
  }

  addButton.addEventListener('click', addHeadline);

  const params = new URLSearchParams(window.location.search);
  const autoLive = params.get('live') !== '0';

  if (autoLive) {
    window.setTimeout(addHeadline, 2400);
    window.setTimeout(addHeadline, 6800);
  }

  window.__lingualensDemo = {
    addHeadline,
    get added() {
      return added;
    },
  };
})();
