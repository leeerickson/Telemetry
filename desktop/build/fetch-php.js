// Downloads the PHP runtimes (static builds published by the NativePHP project) into ./php/<platform>-<arch>/.
// The download is pinned: one exact commit of their repository, and each file must match the checksum
// recorded here, so a build always ships the same PHP and a changed or damaged file stops the build.
// To move to a newer PHP: change COMMIT, run with PHP_ALLOW_UNPINNED=1 to print the new checksums, and paste them in.
const fs = require('fs'), path = require('path'), https = require('https'), crypto = require('crypto');
const extract = require('extract-zip');
const VER = process.env.PHP_VERSION || '8.3';
const COMMIT = '8afe29c9e2c1672d40aa6afd7f0f6099babe0d42';
const SHA256 = {
  '8.3': {
    'win32-x64': '5b760f635c949e5d4f8b472dd9f0e87ca149f74afac70507fc2770f728c4e897',
    'darwin-arm64': '819a214b8a283eb999de465412375918de0fab4e14c67fa2e876de1e16d1a889',
    'darwin-x64': '2bc692604f9c15ecb20fa2e5552c6288b9ba22a5f454bfca4f1336bcf4caf7cc',
    'linux-x64': 'aeec695114d1d7a88e2a9aafd1a6ecb2388a1b61bdb17ec2a3294fe480936c91',
  },
};
const TARGETS = { 'win32-x64': 'win/x64', 'darwin-arm64': 'mac/arm64', 'darwin-x64': 'mac/x64', 'linux-x64': 'linux/x64' };
const want = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(TARGETS);
function get(url, file) {
  return new Promise((resolve, reject) => {
    https.get(url, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) return resolve(get(r.headers.location, file));
      if (r.statusCode !== 200) return reject(new Error(url + ' -> HTTP ' + r.statusCode));
      const out = fs.createWriteStream(file); r.pipe(out); out.on('finish', () => out.close(resolve));
    }).on('error', reject);
  });
}
(async () => {
  for (const t of want) {
    if (!TARGETS[t]) throw new Error('Unknown target ' + t);
    const dir = path.join(__dirname, '..', 'php', t); fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'php.zip');
    await get('https://raw.githubusercontent.com/NativePHP/php-bin/' + COMMIT + '/bin/' + TARGETS[t] + '/php-' + VER + '.zip', zip);
    const sum = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'), expect = (SHA256[VER] || {})[t];
    if (sum !== expect) {
      if (!process.env.PHP_ALLOW_UNPINNED) { fs.unlinkSync(zip); throw new Error(t + ': PHP ' + VER + ' download does not match its recorded checksum (got ' + sum + ').'); }
      console.log(t + ': not pinned, sha256 ' + sum);
    }
    await extract(zip, { dir }); fs.unlinkSync(zip);
    if (!t.startsWith('win32')) fs.chmodSync(path.join(dir, 'php'), 0o755);
    console.log(t + ': ' + fs.readdirSync(dir).join(', '));
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
