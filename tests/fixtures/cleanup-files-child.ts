// A server process that a test kills while it holds one private file.
import { createCleanupFiles } from '../../src/cleanup-session.ts';
import { createMedia } from '../../src/media.ts';
import { createTagWriter, writeTags } from '../../src/tags.ts';
import {
  cleanupState,
  heldBody,
  songBytes,
  songChanges,
} from '../helpers/cleanup-files.ts';

const [dataDir, stage] = Deno.args;
function ready() {
  Deno.writeTextFileSync(`${dataDir}/ready`, stage);
}
// Only the test ends this process, also while it waits for bytes.
setInterval(() => {}, 1000);
const forever = () => new Promise<never>(() => {});
const service = await createCleanupFiles({
  dataDir,
  state: cleanupState({}).state,
  media: createMedia(),
  writeTags: stage === 'writing'
    ? createTagWriter({
      editCopy: () => {
        ready();
        return forever();
      },
    })
    : writeTags,
});
const song = await songBytes();
const held = heldBody(song.subarray(0, 1000));
if (stage === 'receiving') void held.reached.then(ready);
const result = await service.file({
  name: 'song.mp3',
  changes: songChanges,
  body: stage === 'receiving' ? held.stream : new Blob([song]).stream(),
});
await result.body.getReader().read();
ready();
await forever();
