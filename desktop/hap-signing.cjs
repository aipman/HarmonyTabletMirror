'use strict';

const { execFile } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { captureBundle } = require('./install.cjs');

const exec = promisify(execFile);

// The bridge contains code only. Signing arguments arrive on stdin, with each
// UTF-8 value encoded on its own line to preserve Windows paths and passwords.
const windowsSigner = `
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.SignatureException;
import java.util.Base64;

import com.ohos.hapsigntool.HapSignTool;
import org.bouncycastle.cert.X509CertificateHolder;
import org.bouncycastle.cms.CMSSignedData;
import org.bouncycastle.cms.SignerInformation;
import org.bouncycastle.cms.jcajce.JcaSimpleSignerInfoVerifierBuilder;
import org.bouncycastle.jce.provider.BouncyCastleProvider;

class HmtSigner {
    public static void main(String[] args) throws Exception {
        if ("sign-app".equals(args[0])) {
            var decoder = Base64.getDecoder();
            try (var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
                HapSignTool.main(input.lines()
                    .map(line -> new String(decoder.decode(line), StandardCharsets.UTF_8))
                    .toArray(String[]::new));
            }
            return;
        }
        if (!"verify-profile".equals(args[0])) {
            throw new IllegalArgumentException("Unknown signing operation");
        }
        var signed = new CMSSignedData(Files.readAllBytes(Path.of(args[1])));
        var signers = signed.getSignerInfos().getSigners();
        if (signers.isEmpty() || signed.getSignedContent() == null) {
            throw new IOException("No signed profile content");
        }
        var verifier = new JcaSimpleSignerInfoVerifierBuilder().setProvider(new BouncyCastleProvider());
        var certificates = signed.getCertificates().getMatches(null);
        for (SignerInformation signer : signers) {
            X509CertificateHolder certificate = certificates.stream()
                .filter(signer.getSID()::match)
                .findFirst()
                .orElseThrow(() -> new SignatureException("Missing profile signer certificate"));
            if (!signer.verify(verifier.build(certificate))) {
                throw new SignatureException("Invalid profile signature");
            }
        }
        signed.getSignedContent().write(System.out);
    }
}
`;

/*
 * Run inside DevEco's bundled Node, where the Java signing tool and Hvigor's
 * password decoder are available. The script is passed inline so it also works
 * when Electron packages the application inside an ASAR archive.
 */
function runSigner(studio, project, input, output, udid, expectedBundle, java, jar, bridge) {
  const { spawnSync } = require('node:child_process');
  const { readFileSync, statSync } = require('node:fs');
  const path = require('node:path');
  const plugin = path.join(studio, 'tools/hvigor/hvigor-ohos-plugin');
  let stage = 2;
  function fail(code = stage) {
    process.exitCode = code;
  }

  try {
    const json5 = require(path.join(plugin, 'node_modules/json5'));
    const config = json5.parse(readFileSync(path.join(project, 'build-profile.json5'), 'utf8'));
    const product = config.app?.products?.find(item => item.name === 'default');
    const signing = config.app?.signingConfigs?.find(item => item.name === (product?.signingConfig || 'default'));
    if (!product || signing?.type !== 'HarmonyOS') return fail();
    const { storeFile, storePassword, keyAlias, keyPassword, signAlg, profile, certpath } = signing.material ?? {};
    const values = [storeFile, storePassword, keyAlias, keyPassword, signAlg, profile, certpath];
    if (values.some(value => typeof value !== 'string' || !value || value.includes('\0'))) {
      return fail();
    }

    stage = 3;
    const profileFile = path.resolve(project, profile);
    const verifyOptions = { encoding: 'utf8', timeout: bridge ? 20_000 : 5000, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
    const verified = bridge
      ? spawnSync(java, ['--class-path', jar, bridge, 'verify-profile', profileFile], verifyOptions)
      : spawnSync('/usr/bin/openssl', ['cms', '-verify', '-noverify', '-inform', 'DER', '-in', profileFile], verifyOptions);
    if (verified.status !== 0) return fail();
    const profileData = JSON.parse(verified.stdout);
    if (profileData.type !== 'debug') return fail();
    if (profileData['bundle-info']?.['bundle-name'] !== expectedBundle) return fail(4);
    const expiresAt = profileData.validity?.['not-after'] * 1000;
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return fail();
    if (expiresAt <= Date.now()) return fail(9);
    const deviceIds = profileData['debug-info']?.['device-ids'];
    if (!Array.isArray(deviceIds) || !deviceIds.some(id => typeof id === 'string' && id.toLowerCase() === udid.toLowerCase())) {
      return fail(5);
    }

    stage = 6;
    const { DecipherUtil } = require(path.join(plugin, 'src/utils/decipher-util.js'));
    const keystoreFile = path.resolve(project, storeFile);
    const keyDirectory = path.dirname(keystoreFile);
    const storePwd = DecipherUtil.decryptPwd(keyDirectory, storePassword, 'storePassword');
    const keyPwd = DecipherUtil.decryptPwd(keyDirectory, keyPassword, 'keyPassword');

    stage = 7;
    const args = [
      'sign-app', '-mode', 'localSign',
      '-keystoreFile', keystoreFile, '-keystorePwd', storePwd, '-keyAlias', keyAlias, '-keyPwd', keyPwd,
      '-signAlg', signAlg, '-profileFile', profileFile, '-appCertFile', path.resolve(project, certpath),
      '-inFile', input, '-outFile', output,
    ];
    const launcher = bridge ? ['--class-path', jar, bridge, 'sign-app'] : ['@/dev/stdin'];
    const signerInput = bridge
      ? args.map(value => Buffer.from(value, 'utf8').toString('base64')).join('\n') + '\n'
      : ['-jar', jar, ...args].map(value => JSON.stringify(value)).join('\n') + '\n';
    const result = spawnSync(java, launcher, {
      input: signerInput, stdio: ['pipe', 'ignore', 'ignore'], timeout: 60_000, windowsHide: true,
    });
    if (result.status !== 0) return fail();

    stage = 8;
    if (statSync(output).size === 0) return fail();
    console.log('HAP_PROFILE_EXPIRES_AT=' + expiresAt);
  } catch {
    fail();
  }
}

const statusMessages = {
  2: '未找到 DevEco CLI 为 default 产品生成的 HarmonyOS 签名配置',
  3: '无法读取有效的 HarmonyOS 调试 Profile',
  4: '调试 Profile 的应用包名与随软件提供的投屏应用不匹配',
  5: '调试 Profile 中没有所选 USB 设备的 UDID，请确认已注册该设备后重新生成签名',
  6: '无法读取 DevEco Studio 的本地签名材料，请确认 IDE 版本和签名配置',
  7: 'DevEco Studio 的 HAP 签名工具执行失败，请检查签名材料是否有效',
  8: 'DevEco Studio 没有生成签名后的 HAP',
  9: '调试 Profile 已过期，请重新生成签名',
};

async function signingTools(studio, windows) {
  const node = path.join(studio, windows ? 'tools/node/node.exe' : 'tools/node/bin/node');
  const java = path.join(studio, windows ? 'jbr/bin/java.exe' : 'jbr/Contents/Home/bin/java');
  const jar = path.join(studio, 'sdk/default/openharmony/toolchains/lib/hap-sign-tool.jar');
  try {
    await Promise.all([
      fs.access(node, constants.X_OK),
      fs.access(java, constants.X_OK),
      fs.access(jar, constants.R_OK),
    ]);
  } catch {
    throw new Error('自动签名需要 DevEco Studio 的 HAP 签名工具。请安装 DevEco Studio 或设置 DEVECO_HOME。已有签名 HAP 可用「安装hap包」直接安装。');
  }
  return { node, java, jar };
}

async function signHap({ studio, project, input, output, udid }, { windows = process.platform === 'win32' } = {}) {
  if (typeof udid !== 'string' || !/^[a-zA-Z0-9-]{4,128}$/.test(udid)) {
    throw new Error('无法确认所选 USB 设备的 UDID');
  }
  const { node, java, jar } = await signingTools(studio, windows);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'hmt-hap-signing-'));
  try {
    // Hvigor usually resolves this dependency from its own project cache.
    const namespace = path.join(work, '@ohos');
    await fs.mkdir(namespace);
    await fs.symlink(path.join(studio, 'tools/hvigor/hvigor'), path.join(namespace, 'hvigor'), windows ? 'junction' : 'dir');
    const bridge = windows ? path.join(work, 'HmtSigner.java') : '';
    if (bridge) await fs.writeFile(bridge, windowsSigner);
    const staged = path.join(work, 'capture-signed.hap');
    const env = { ...process.env, NODE_PATH: work };
    for (const variable of ['NODE_OPTIONS', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS']) {
      delete env[variable];
    }
    let result;
    try {
      result = await exec(node, [
        '-e', `(${runSigner.toString()})(...process.argv.slice(1))`, '--',
        studio, project, path.resolve(input), staged, udid, captureBundle, java, jar, bridge,
      ], { env, cwd: work, maxBuffer: 128 * 1024, timeout: windows ? 90_000 : 75_000, windowsHide: true });
    } catch (error) {
      // Some DevEco failures contain signing paths or data. Expose only the stage.
      const failure = new Error(statusMessages[error.code] || '无法运行 DevEco Studio 的 HAP 签名工具');
      if (error.code === 5) failure.code = 'HAP_PROFILE_DEVICE';
      if (error.code === 9) failure.code = 'HAP_PROFILE_EXPIRED';
      throw failure;
    }
    const expiry = /^HAP_PROFILE_EXPIRES_AT=(\d+)$/m.exec(result.stdout);
    if (!expiry) throw new Error('无法确认调试 Profile 的有效期限');
    await fs.copyFile(staged, output, constants.COPYFILE_EXCL);
    return { expiresAt: Number(expiry[1]) };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

module.exports = { signHap, signingTools };
