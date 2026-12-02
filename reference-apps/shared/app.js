import { app, platform } from '/settings.js';

const configurations = {
  notes: {
    name: 'Personal Notes', action: 'Save note', empty: 'No notes yet.',
    fields: [['title', 'Title', 'text'], ['body', 'Note', 'textarea']],
    list: cc => cc.table('notes').list(),
    save: (cc, values) => cc.table('notes').create(values),
    describe: row => [row.title, row.body].filter(Boolean).join('\n'),
  },
  calendar: {
    name: 'Smart Calendar', action: 'Add event', empty: 'No calendar events yet.',
    fields: [['title', 'Title', 'text'], ['starts_at', 'Starts', 'datetime-local']],
    list: cc => cc.table('events').list({ order: 'starts_at asc' }),
    async save(cc, values) {
      const row = await cc.table('events').create({ ...values, starts_at: new Date(values.starts_at).toISOString() });
      try {
        await cc.emit('calendar.event_created', { eventId: row.id, startsAt: row.starts_at });
      } catch {
        return 'Event saved. Its notification could not be queued.';
      }
    },
    describe: row => `${new Date(row.starts_at).toLocaleString()} • ${row.title}`,
  },
  crm: {
    name: 'Business CRM', action: 'Save contact', empty: 'No contacts yet.',
    fields: [['name', 'Name', 'text'], ['email', 'Email', 'email']],
    list: cc => cc.contacts.list(),
    save: (cc, values) => cc.contacts.upsert(values),
    describe: row => `${row.name} • ${row.email ?? row.phone}`,
  },
};

const view = configurations[app];
const form = document.querySelector('#editor');
const status = document.querySelector('#status');
const records = document.querySelector('#records');
document.title = view.name;
document.querySelector('#title').textContent = view.name;

function renderRows(container, rows, describe) {
  container.replaceChildren(...rows.map(row => {
    const li = document.createElement('li');
    li.textContent = describe(row);
    return li;
  }));
}

function setupForm() {
  for (const [key, title, kind] of view.fields) {
    const label = document.createElement('label');
    label.textContent = title;
    const input = document.createElement(kind === 'textarea' ? 'textarea' : 'input');
    if (kind !== 'textarea') input.type = kind;
    input.name = key;
    input.required = kind !== 'textarea';
    label.append(input);
    form.append(label);
  }
  const submit = document.createElement('button');
  submit.textContent = view.action;
  form.append(submit);
  form.hidden = false;
  return submit;
}

try {
  const { connect } = await import(new URL('/sdk/app.js', platform));
  const cc = await connect({ platform });
  const refresh = async message => {
    const rows = await view.list(cc);
    renderRows(records, rows, view.describe);
    status.textContent = message ?? (rows.length ? '' : view.empty);
    if (app === 'calendar') {
      const directory = document.querySelector('#directory');
      renderRows(directory.querySelector('ul'), await cc.contacts.list(), row => row.name);
      directory.hidden = false;
    }
  };

  await refresh();
  const submit = setupForm();
  form.addEventListener('submit', async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const result = await view.save(cc, Object.fromEntries(new FormData(form)));
      form.reset();
      await refresh(typeof result === 'string' ? result : 'Saved.');
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
} catch (error) {
  status.textContent = error.message;
}
