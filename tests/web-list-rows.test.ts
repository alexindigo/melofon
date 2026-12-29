import { assertEquals } from '@std/assert';

const root = new URL('../web/src/ui/', import.meta.url);

/** Lists without `keyed`, which nobody loses a click in. */
const allowed = {
  'the same choices all the time': [
    'Shell.tsx: libraryViews',
    'Shell.tsx: sections',
    'components/MediaActionMenu.tsx: actions',
    'components/RatingStars.tsx: ratings',
    'primitives/SegmentedControl.tsx: props.options',
    'views/SearchView.tsx: searchGroups',
    'views/settings/SettingsLayout.tsx: personalAllowed()',
    'views/settings/SettingsLayout.tsx: sections.filter(allowed)',
  ],
  'IDs and names, which are the same ones in new data': [
    'components/QueueList.tsx: rows().map((item) => item.entryId)',
    'components/SchemaSettingsForm.tsx: extra()',
    'components/SchemaSettingsForm.tsx: props.field.choices?.map((item) => item.value)',
    'components/SchemaSettingsForm.tsx: props.visible ?? props.fields.map((field) => field.key)',
    'components/SpeakerControls.tsx: rooms().map((room) => room.member.id)',
    'components/SpeakerManagerDialog.tsx: props.ids',
    'views/FoldersView.tsx: segments()',
    'views/PodcastDetailView.tsx: [...items().keys()]',
    'views/SharesView.tsx: [...byId().keys()]',
    'views/settings/BookmarksView.tsx: [...byId().keys()]',
    'views/settings/LibrariesView.tsx: data().map((library) => library.id)',
    'views/settings/ProposalsView.tsx: page().ids',
  ],
  'records which the page itself keeps': [
    'views/settings/LogView.tsx: records().toReversed()',
  ],
  'rows without a control': [
    'components/LyricsView.tsx: line.vocals',
    'components/LyricsView.tsx: lyricFragments(props.text, props.cues!)',
    'components/LyricsView.tsx: variant()?.lines',
    'components/SongTable.tsx: playlists.state.data?.items',
    'views/VideoPlayerView.tsx: player.state.playback?.captions',
    'views/settings/HatsView.tsx: hat().errors',
    'views/settings/LibrariesView.tsx: data().problems',
    'views/settings/OverviewView.tsx: data().server.listens',
    'views/settings/OverviewView.tsx: data().server.warnings',
    'views/settings/ProposalsView.tsx: entries()',
    'views/settings/ProposalsView.tsx: props.refused',
    'views/settings/TagFixParts.tsx: field().values',
    'views/settings/TagFixParts.tsx: field().values',
    'views/settings/TagFixParts.tsx: props.parts',
    'views/settings/UsersView.tsx: data()',
  ],
};

/** The text of a JSX attribute value, up to its closing brace. */
function braced(text: string, from: number): string {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}' && --depth === 0) return text.slice(from + 1, i);
  }
  throw new Error('Unclosed brace');
}

/** The attributes of a tag, without its children. A `>` in braces is code. */
function openingTag(text: string): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') depth++;
    if (text[i] === '}') depth--;
    if (text[i] === '>' && depth === 0) return text.slice(0, i);
  }
  throw new Error('Unclosed tag');
}

/** Every `<For>` which draws its rows again when their objects are new. */
function redrawnLists(source: string): string[] {
  return source.split(/<For\b/).slice(1).flatMap((list) => {
    const tag = openingTag(list);
    const each = braced(tag, tag.indexOf('{', tag.search(/\beach=\{/)));
    return /\bkeyed=/.test(tag.replace(each, ''))
      ? []
      : [each.replaceAll(/\s+/g, ' ').trim()];
  });
}

async function sources(directory: URL): Promise<[string, string][]> {
  const found: [string, string][] = [];
  for await (const entry of Deno.readDir(directory)) {
    const url = new URL(entry.name + (entry.isDirectory ? '/' : ''), directory);
    if (entry.isDirectory) found.push(...await sources(url));
    else if (entry.name.endsWith('.tsx')) {
      found.push([
        url.pathname.slice(root.pathname.length),
        await Deno.readTextFile(url),
      ]);
    }
  }
  return found;
}

Deno.test('a list without `keyed` is found, one with it is not', () => {
  assertEquals(
    redrawnLists(`
      <For each={page.items} fallback={<p>None</p>}>
        {(row) => <Row row={row} />}
      </For>
      <For
        each={page.items.map((row) => ({ ...row }))}
        keyed={(row) => row.id}
      >
        {(row) => <Row row={row()} />}
      </For>
    `),
    ['page.items'],
  );
  // The `keyed` of a child is not that of the list.
  assertEquals(
    redrawnLists(
      '<For each={rows()} fallback={<p>a</p>}>{(row) => <Row keyed={row.id} />}</For>' +
        '<For each={kept()} keyed={(row) => row.id}>{(row) => <Row />}</For>',
    ),
    ['rows()'],
  );
});

Deno.test('every list on a page keeps its rows when the same data arrives again', async () => {
  const redrawn = (await sources(root)).flatMap(([file, text]) =>
    redrawnLists(text).map((each) => `${file}: ${each}`)
  );
  assertEquals(
    redrawn.sort(),
    Object.values(allowed).flat().sort(),
    'Give <For> `keyed={(row) => row.id}`, or a refresh takes away the control which is being pressed.',
  );
});
