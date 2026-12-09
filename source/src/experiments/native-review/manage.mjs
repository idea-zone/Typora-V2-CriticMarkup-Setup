import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rmdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bridgeSource, nativeReviewStylesheet, patchRenderer } from './prepare.mjs';

const assets = [
  { name: 'index-qpuCYRhC.js', original: '146ef532a2405ceb99a90a4f616cfb74de84949b6787b9758389de5267d48e7d', legacy: '08d01fd22f3aea479bf1a4bcb7dba00f8d2a8dd18d219c5e5576bd5173c3ac87' },
  { name: 'win-CFJDRlQX.css', original: 'fbe51b64c3f99eb036c1a093e992cc49731169bf15f6ad45a6357a078c5c9e4a', legacy: '537802166e1843c243ae5d1dd75a7bcde924a32583583438d92ec3fceaeb13fe' },
];
const digest = data => createHash('sha256').update(data).digest('hex');
const previousRenderers = new Set([
  '72d0ccec554966fbbaa0377966dc790f0c2c8f1034a14977d8ea7757f06b7c39',
  '7489377c65b531ee381edcc998e97fc5b8eacd65a9fa1245ef8fec944b1c23ad',
  'efc4f5639b3cb65e553d50e5500663a5d4b1e35974636d815938519fdb5446cb',
]);
const previousStylesheet = 'f66d6e196c237cea30891c2ce656e3322cc55489a0b56342184ba326e3922e4f';
const groupedCommentRenderers = new Set([
  '9a2029ea76d8d7c072c4efab93afe97730482ad0bd7da6fb2494c289d1ba8b19',
  '3ff3a20a88c783c781a67bc76c7ca9ace9633e1595498c86c4301601675c6e95',
]);
const groupedCommentStylesheet = 'c2c7a60857d9fcaf7f625ebabe139b2e96ad2eed4a37fe8f259d4d70419106f2';
const replyIconRevisions = [
  ['626cdf5bd46acd9eb52eb7af170b2cb83ab97c38c21c3d226c4a7cf41c4fb009', '68e2f295aa0e4f7db82195b9813a9be4928bffaf58564c38730c02d1a150d11a'],
  ['b741c4bf7554862b7881db0215ec2ed2f9997eec6a02dbde9fd8aee3e6943516', '6b12f581024645695397eb2c5f0c7f8198859de26ba8e73f572d6c70703728f7'],
  ['5fe4455c3534eb7508203c588e450e9a8accd93c431609b40c6f620e9613383e', '41eb85287c47967af8f5a7e204f0da6287baf07370087b49a7abc4eac204d790'],
  ['894020c0bf47bac8cf058fece594b4bddaf6d69ae9a55feabe6adfb12b485fd1', '41eb85287c47967af8f5a7e204f0da6287baf07370087b49a7abc4eac204d790'],
  ['75095df48ed860c50218a7a8b609d325895f68f1a8094e53a4af03a98ffcc2ce', '41eb85287c47967af8f5a7e204f0da6287baf07370087b49a7abc4eac204d790'],
  ['4cad1a97902efd6d80b86c2dccba094f5c9514bd31669fd55467d7e0dfbef887', '224333830e46adc727a6f10dd953ce569ca80d0f9b882995a0684a0574d5d284'],
  ['6f6110834c943f9c9a318f43d404ebea30b83dd1f5bffe335c01a8d33a62a9a7', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['331ebe45aa1225367ec12880947c2928bd83bcc055cc846d0fb73cef7f63d483', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['0b24457e59e52beab508a90e547220e46884fdd5c02532096d7d6224d1f29024', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['28c7b486da1d23e51bb822aa04af9f6d1625e37d7dbd1d7514cde23eb8b3fcd6', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['a232bafda85179fed590f8f27a2e2447ef60f97f28e7f30f87c878ee863fcab5', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['db18250171a1900e264d1bc1e1fedf09002af5192e597d141d040a516d4de1f5', '8a64a2c19c7b2c3808fafa42c963e39e525d5d8ece10299c51c53ba7b824ba0b'],
  ['1c31d3b60bd6b2cd35b074635dab420becb7e86a13d54fa7f2d74401b639bfa8', '6c874299f1a5c49df94b56a026d10ef1c38414ed6f7c7449f744a06722b9f998'],
  ['66fb84e58f5b59f3d9bad59241a1885dd6ebe4659e1667a6b34d22d72876204e', '6c874299f1a5c49df94b56a026d10ef1c38414ed6f7c7449f744a06722b9f998'],
  ['9403ba70a242e3df3f2f8f0d5b76c3e0410a3426659d27dc91432164ff51974e', '254196d8a3d4fd304a5823f24dd035b4bb0be21304b31ca511fba5bbb1577e11'],
];
const legacyBackup = 'CriticMarkup-native-review-backup-0b44c59e287a';
const backupName = 'CriticMarkup-native-review-original-beta4';

async function checked(path, directory = false) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) throw Error(`Unexpected path: ${path}`);
  return path;
}

async function stateOf(root) {
  const directory = await checked(join(await checked(join(root, 'Renderer'), true), 'assets'), true);
  const installed = await Promise.all(assets.map(async asset => {
    const path = await checked(join(directory, asset.name));
    return { path, bytes: await readFile(path) };
  }));
  return { directory, installed };
}

async function backups(root) {
  for (const name of [backupName, legacyBackup]) {
    try {
      const folder = await checked(join(root, name), true);
      const files = await Promise.all(assets.map(async asset => readFile(await checked(join(folder, asset.name)))));
      if (files.every((bytes, index) => digest(bytes) === assets[index].original)) return files;
      throw Error(`Original backup fingerprint mismatch: ${folder}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw Error('Verified Typora beta4 original backup is missing.');
}

export async function manage(action, install) {
  if (!['enable', 'disable', 'status'].includes(action) || !install) throw Error('Usage: node src/experiments/native-review/manage.mjs <enable|disable|status> <Typora install directory>');
  const requested = resolve(install);
  const root = await realpath(await checked(requested, true));
  if (root.toLowerCase() !== requested.toLowerCase()) throw Error(`Use the real installation directory: ${root}`);
  const exe = await readFile(await checked(join(root, 'Typora.exe')));
  if (digest(exe) !== '7f463a8c4f762b61c276cda71f3fb87c4871d1753b417a83744d98de5f8e7672') {
    if (action === 'status') return 'unsupported';
    throw Error('Unsupported Typora version. Installation left untouched.');
  }

  const lock = join(root, 'CriticMarkup-native-review.lock');
  if (action !== 'status') await mkdir(lock);
  try {
    const { directory, installed } = await stateOf(root);
    const hashes = installed.map(file => digest(file.bytes));
    const stock = hashes.every((hash, index) => hash === assets[index].original);
    if (stock && action !== 'enable') return 'original';

    const originals = stock ? installed.map(file => file.bytes) : await backups(root);
    const [panel, prototype, bridge] = await Promise.all([
      readFile(new URL('../../theme/criticmarkup-native-panel.css', import.meta.url), 'utf8'),
      readFile(new URL('./prototype.css', import.meta.url), 'utf8'), bridgeSource(),
    ]);
    const enhanced = [Buffer.from(patchRenderer(originals[0].toString(), bridge)),
      Buffer.from(nativeReviewStylesheet(originals[1].toString(), panel, prototype))];
    const enabled = hashes.every((hash, index) => hash === digest(enhanced[index]));
    const legacy = hashes.every((hash, index) => hash === assets[index].legacy);
    const previous = (previousRenderers.has(hashes[0]) && hashes[1] === previousStylesheet) ||
      (groupedCommentRenderers.has(hashes[0]) && hashes[1] === groupedCommentStylesheet) ||
      replyIconRevisions.some(pair => hashes.every((hash, index) => hash === pair[index]));
    const current = stock ? 'original' : enabled ? 'switchable' : previous ? 'previous' : legacy ? 'legacy' : 'unknown';
    if (action === 'status' || (action === 'enable' && enabled)) return current;
    if (current === 'unknown') throw Error('Unrecognized renderer or stylesheet. Installation left untouched.');

    const target = action === 'enable' ? enhanced : originals;
    const staging = await mkdtemp(join(directory, '.cm-native-review-'));
    if (stock) {
      // Publish a complete backup in one rename before touching either live file.
      const save = join(staging, 'original');
      await mkdir(save);
      await Promise.all(assets.map((asset, index) => writeFile(join(save, asset.name), originals[index], { flag: 'wx' })));
      try { await rename(save, join(root, backupName)); }
      catch (error) {
        if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes(error.code)) throw error;
        await backups(root);
      }
    }
    const files = await Promise.all(installed.map(async (file, index) => {
      const candidate = join(staging, assets[index].name);
      const previous = `${candidate}.previous`;
      await writeFile(candidate, target[index], { flag: 'wx' });
      await writeFile(previous, file.bytes, { flag: 'wx' });
      return { ...file, candidate, previous, expected: target[index] };
    }));
    const applied = [];
    try {
      for (const file of files) {
        if (!(await readFile(await checked(file.path))).equals(file.bytes)) throw Error(`File changed during deployment: ${file.path}`);
        await rename(file.candidate, file.path);
        applied.push(file);
      }
      for (const file of files) {
        if (!(await readFile(file.path)).equals(file.expected)) throw Error(`Installation verification failed: ${file.path}`);
      }
    } catch (error) {
      const restored = await Promise.allSettled(applied.reverse().map(file => rename(file.previous, file.path)));
      if (restored.some(result => result.status === 'rejected')) throw Error(`Rollback incomplete. Recovery files are in ${staging}`, { cause: error });
      throw error;
    }
    console.log(`Previous files: ${staging}`);
    return action === 'enable' ? 'switchable' : 'original';
  } finally {
    if (action !== 'status') await rmdir(lock);
  }
}

if (import.meta.main) {
  const [action, install] = process.argv.slice(2);
  console.log(await manage(action, install));
}
