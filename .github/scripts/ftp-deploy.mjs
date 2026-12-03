import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function escapeLftp(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

function runLftpScript(scriptContent) {
  const tmpFile = path.join(
    os.tmpdir(),
    `lftp-deploy-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
  );
  fs.writeFileSync(tmpFile, scriptContent, {encoding: 'utf8', mode: 0o600});
  try {
    return spawnSync('lftp', ['-f', tmpFile], {encoding: 'utf8'});
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup error
    }
  }
}

function runLftpInherit(scriptContent) {
  const tmpFile = path.join(
    os.tmpdir(),
    `lftp-deploy-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`,
  );
  fs.writeFileSync(tmpFile, scriptContent, {encoding: 'utf8', mode: 0o600});
  try {
    return spawnSync('lftp', ['-f', tmpFile], {stdio: 'inherit'});
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // Ignore cleanup error
    }
  }
}

function sanitizeServer(raw) {
  return raw
    .trim()
    .replace(/^ftps?:\/\//i, '')
    .replace(/\/+$/, '');
}

function normalizeServerDir(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.') return '';
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

function main() {
  const server = sanitizeServer(process.env.FTP_SERVER || '');
  const username = (process.env.FTP_USERNAME || '').trim();
  const password = process.env.FTP_PASSWORD || '';
  const requestedDir = normalizeServerDir(process.env.FTP_SERVER_DIR || '');

  if (!server || !username || !password) {
    console.error(
      'Missing FTP secrets. Please configure FTP_SERVER, FTP_USERNAME, and FTP_PASSWORD in GitHub repository secrets.',
    );
    process.exit(1);
  }

  const distDir = path.resolve(process.cwd(), 'dist');
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    console.error('Build output dist/index.html not found.');
    process.exit(1);
  }

  let sslAllow = true;

  const probeScript = (useSsl) => `
set cmd:fail-exit true
set ftp:ssl-allow ${useSsl ? 'true' : 'false'}
set ftp:ssl-force false
set ssl:verify-certificate no
set ftp:passive-mode true
set net:max-retries 2
set net:timeout 20
open -u "${escapeLftp(username)}","${escapeLftp(password)}" "${escapeLftp(server)}"
pwd
cls -1
bye
`;

  let probeRes = runLftpScript(probeScript(true));
  if (probeRes.status !== 0) {
    const errText = `${probeRes.stderr || ''}\n${probeRes.stdout || ''}`;
    console.warn('FTPS probe failed, retrying without explicit TLS:', errText.trim());
    const plainRes = runLftpScript(probeScript(false));
    if (plainRes.status !== 0) {
      console.error('FTP connection probe failed.');
      if (plainRes.stdout) console.error(plainRes.stdout);
      if (plainRes.stderr) console.error(plainRes.stderr);
      process.exit(plainRes.status || 1);
    }
    sslAllow = false;
    probeRes = plainRes;
  }

  const probeLines = (probeRes.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const remotePwd = probeLines[0] || '';
  const rootEntries = probeLines
    .slice(1)
    .map((line) => line.replace(/\/+$/, ''))
    .filter(Boolean);

  console.log(`FTP login directory: ${remotePwd || '(unknown)'}`);
  console.log(`Top-level entries found: ${rootEntries.slice(0, 15).join(', ') || '(empty)'}`);

  const hasPublicHtmlInRoot = rootEntries.includes('public_html');
  let targetDir = requestedDir;

  if (hasPublicHtmlInRoot && (!targetDir || targetDir === '.' || targetDir === '/')) {
    targetDir = 'public_html';
  } else if (!targetDir || targetDir === '/') {
    targetDir = '.';
  } else if (
    (targetDir === '/public_html' || targetDir === 'public_html') &&
    !hasPublicHtmlInRoot
  ) {
    console.log(
      'FTP account is already rooted inside public_html; deploying to current FTP directory (.).',
    );
    targetDir = '.';
  } else if (targetDir.startsWith('/')) {
    const relativeCandidate = targetDir.replace(/^\/+/, '');
    const firstSegment = relativeCandidate.split('/')[0];
    if (rootEntries.includes(firstSegment)) {
      targetDir = relativeCandidate;
    }
  }

  console.log(
    `Deploying ./dist to "${targetDir}" on ${server} (SSL: ${sslAllow ? 'enabled' : 'disabled'})...`,
  );

  const cdBlock =
    targetDir === '.' || targetDir === ''
      ? ''
      : `set cmd:fail-exit false\nmkdir -p "${escapeLftp(targetDir)}"\nset cmd:fail-exit true\ncd "${escapeLftp(targetDir)}"\n`;

  const hasAssetsDir = fs.existsSync(path.join(distDir, 'assets'));

  const assetsBlock = hasAssetsDir
    ? `set cmd:fail-exit false\nmkdir -p "assets"\nset cmd:fail-exit true\nmirror --reverse --delete --no-perms --verbose --parallel=2 "./dist/assets" "assets"\n`
    : '';

  const forceUploadLines = ['index.html', '.htaccess', 'manifest.webmanifest', 'sw.js']
    .filter((file) => fs.existsSync(path.join(distDir, file)))
    .map((file) => `put "dist/${file}" -o "${file}"`)
    .join('\n');

  const deployScript = `
set cmd:fail-exit true
set ftp:ssl-allow ${sslAllow ? 'true' : 'false'}
set ftp:ssl-force false
set ssl:verify-certificate no
set ftp:passive-mode true
set ftp:list-options -a
set net:max-retries 3
set net:timeout 25
open -u "${escapeLftp(username)}","${escapeLftp(password)}" "${escapeLftp(server)}"
${cdBlock}mirror --reverse --no-perms --verbose --parallel=2 --exclude-glob "assets/" --exclude-glob "assets/**" --exclude-glob "api/data/" --exclude-glob "api/data/**" --exclude-glob ".git*" "./dist" "."
${assetsBlock}${forceUploadLines}
bye
`;

  const deployRes = runLftpInherit(deployScript);
  if (deployRes.status !== 0) {
    console.error(`FTP deployment failed with exit code ${deployRes.status}.`);
    process.exit(deployRes.status || 1);
  }

  console.log('Deployment to public_html completed successfully.');
}

main();
