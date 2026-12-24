const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const check = require('./check-initialize.cjs');

function fixture() {
    const context = {
        repo: { owner: 'owner', repo: 'repo' },
        runId: 123,
        sha: 'commit'
    };
    const runAttempt = 2;
    const jobs = ['Debug', 'Release'].flatMap(configuration =>
        ['windows-latest', 'ubuntu-latest', 'macos-latest'].map(image => ({
            id: configuration === 'Release' ? 200 : 100,
            name: `Initialize (${configuration}, ${image})`,
            run_id: context.runId,
            run_attempt: runAttempt,
            head_sha: context.sha,
            labels: [image],
            status: 'completed',
            conclusion: 'success',
            steps: [{ name: 'Build', conclusion: 'success' }],
            runner_id: 1,
            runner_name: 'runner',
            check_run_url: `https://api.github.com/repos/owner/repo/check-runs/${configuration === 'Release' ? 200 : 100}`
        }))
    );
    const needs = Object.fromEntries(
        ['preprocess', 'assembly-name', 'debug-dll-error', 'debug-dll-success', 'debug-dll']
            .map(id => [id, { result: 'success' }])
    );
    const annotations = [{
        annotation_level: 'failure',
        message: 'The job was not acquired by Runner of type hosted even after multiple attempts'
    }, {
        annotation_level: 'notice',
        message: 'Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.'
    }];
    const calls = [];
    const outputs = {};
    const warnings = [];
    const tables = [];
    const history = [];
    const actions = { listJobsForWorkflowRunAttempt() {}, listJobsForWorkflowRun() {} };
    const checks = { listAnnotations() {} };
    const github = {
        rest: { actions, checks },
        async paginate(method, parameters) {
            calls.push({ method, parameters });
            if (method === actions.listJobsForWorkflowRunAttempt) {
                return jobs;
            }
            if (method === actions.listJobsForWorkflowRun) {
                return history;
            }
            assert.equal(method, checks.listAnnotations);
            return annotations;
        }
    };
    const core = {
        setOutput(name, value) { outputs[name] = value; },
        warning(message) { warnings.push(message); },
        summary: {
            addHeading() { return this; },
            addTable(table) { tables.push(table); return this; },
            async write() {}
        }
    };
    function unavailable(configuration, image = 'macos-latest') {
        const job = jobs.find(job => job.name === `Initialize (${configuration}, ${image})`);
        Object.assign(job, {
            conclusion: 'cancelled',
            steps: [],
            runner_id: 0,
            runner_name: ''
        });
        return job;
    }
    return {
        jobs, history, needs, annotations, calls, outputs, warnings, tables,
        unavailable, github, context, core, runAttempt,
        run() { return check(this); }
    };
}

test('全構成が成功した場合は macOS の比較を必須にする', async () => {
    const f = fixture();
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'true');
    assert.equal(f.warnings.length, 0);
    assert.equal(f.tables[0].length, 7);
    assert.deepEqual(f.calls[0].parameters, {
        owner: 'owner', repo: 'repo', run_id: 123, attempt_number: 2, per_page: 100
    });
    assert.equal(f.calls.length, 1);
});

test('macOS Release のランナー未取得だけなら比較を省略する', async () => {
    const f = fixture();
    f.unavailable('Release');
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'false');
    assert.equal(f.warnings.length, 1);
    assert.match(f.warnings[0], /Release/);
    assert.deepEqual(f.calls[1].parameters, {
        owner: 'owner', repo: 'repo', check_run_id: 200, per_page: 100
    });
});

test('macOS Debug だけ起動不能でも Release の比較は省略しない', async () => {
    const f = fixture();
    f.unavailable('Debug');
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'true');
    assert.equal(f.warnings.length, 1);
});

test('macOS の両構成が起動不能の場合は両方を警告にする', async () => {
    const f = fixture();
    f.unavailable('Debug');
    f.unavailable('Release');
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'false');
    assert.equal(f.warnings.length, 2);
});

function partialFixture() {
    const f = fixture();
    f.history.push(...f.jobs.map(job => ({ ...job, run_attempt: 1 })));
    f.jobs.splice(0, 5);
    return f;
}

test('部分再実行では成功済みの構成を同一実行の過去結果から引き継ぐ', async () => {
    const f = partialFixture();
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'true');
    assert.equal(f.warnings.length, 0);
    assert.deepEqual(f.calls[1].parameters, {
        owner: 'owner', repo: 'repo', run_id: 123, filter: 'all', per_page: 100
    });
    assert.equal(f.calls.length, 2);
    assert.equal(f.tables[0].slice(1).filter(row => row[1].includes('試行 1')).length, 5);
});

test('部分再実行の起動不能を過去の成功で上書きしない', async () => {
    const f = partialFixture();
    f.unavailable('Release');
    await f.run();
    assert.equal(f.outputs['compare-macos'], 'false');
    assert.equal(f.warnings.length, 1);
});

test('部分再実行で過去の結果を安全に引き継げない場合は失敗する', async t => {
    const cases = [
        ['現在のビルド失敗', f => { f.jobs[0].conclusion = 'failure'; }],
        ['直近の過去結果が失敗', f => {
            f.runAttempt = 3;
            f.jobs[0].run_attempt = 3;
            f.history.push({ ...f.history[0], run_attempt: 2, conclusion: 'failure' });
        }],
        ['過去のランナー未取得は成功として扱わない', f => {
            Object.assign(f.history[2], {
                conclusion: 'cancelled', steps: [], runner_id: 0, runner_name: ''
            });
        }],
        ['別実行の過去結果', f => { f.history[0].run_id = 456; }],
        ['別コミットの過去結果', f => { f.history[0].head_sha = 'other'; }],
        ['過去の結果が重複', f => { f.history.push({ ...f.history[0] }); }],
        ['未来の試行の結果', f => { f.history[0].run_attempt = 3; }],
        ['過去の結果も欠落', f => { f.history.shift(); }]
    ];
    for (const [name, modify] of cases) {
        await t.test(name, async () => {
            const f = partialFixture();
            modify(f);
            await assert.rejects(() => f.run());
            assert.equal(f.outputs['compare-macos'], undefined);
        });
    }
});

test('部分再実行で過去結果の API 取得に失敗した場合も失敗する', async () => {
    const f = partialFixture();
    const paginate = f.github.paginate;
    const error = new Error('過去結果の API を取得できません');
    f.github.paginate = async (method, parameters) => {
        if (method === f.github.rest.actions.listJobsForWorkflowRun) {
            throw error;
        }
        return paginate(method, parameters);
    };
    await assert.rejects(() => f.run(), error);
    assert.equal(f.outputs['compare-macos'], undefined);
});

test('実際の失敗や起動不能と断定できない取消は許容しない', async t => {
    const cases = [
        ['ビルド失敗', (f, job) => { job.conclusion = 'failure'; }],
        ['起動後の取消', (f, job) => { job.steps = [{ name: 'Build', conclusion: 'cancelled' }]; }],
        ['ランナー割り当て済み', (f, job) => { job.runner_id = 1; job.runner_name = 'runner'; }],
        ['ステップ情報欠落', (f, job) => { delete job.steps; }],
        ['ランナー情報欠落', (f, job) => { delete job.runner_id; }],
        ['注釈なしの手動取消', f => { f.annotations.length = 0; }],
        ['容量警告だけ', f => { f.annotations.shift(); }],
        ['原因不明のエラー', f => { f.annotations[0].message = 'Internal server error'; }],
        ['別の失敗注釈も存在', f => {
            f.annotations.push({ annotation_level: 'failure', message: 'Unknown error' });
        }],
        ['注釈URL欠落', (f, job) => { delete job.check_run_url; }]
    ];
    for (const [name, modify] of cases) {
        await t.test(name, async () => {
            const f = fixture();
            const job = f.unavailable('Release');
            modify(f, job);
            await assert.rejects(() => f.run());
            assert.equal(f.outputs['compare-macos'], undefined);
        });
    }
});

test('Windows と Linux のランナー未取得は許容しない', async t => {
    for (const image of ['windows-latest', 'ubuntu-latest']) {
        await t.test(image, async () => {
            const f = fixture();
            f.unavailable('Release', image);
            await assert.rejects(() => f.run(), /成功していません/);
        });
    }
});

test('必須ジョブの失敗やスキップを許容しない', async t => {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
        await t.test(String(result), async () => {
            const f = fixture();
            f.needs['debug-dll'].result = result;
            await assert.rejects(() => f.run(), /必須ジョブ debug-dll/);
            assert.equal(f.calls.length, 0);
        });
    }
});

test('ジョブ欠落・重複・別試行・未完了を成功にしない', async t => {
    const cases = [
        ['欠落', f => { f.jobs.pop(); }],
        ['重複', f => { f.jobs.push({ ...f.jobs[0] }); }],
        ['別試行', f => { f.jobs[0].run_attempt = 1; }],
        ['別実行', f => { f.jobs[0].run_id = 456; }],
        ['別コミット', f => { f.jobs[0].head_sha = 'other'; }],
        ['別ラベル', f => { f.jobs[0].labels = ['macos-latest']; }],
        ['待機中', f => { f.jobs[0].status = 'queued'; }],
        ['試行番号不正', f => { f.runAttempt = undefined; }]
    ];
    for (const [name, modify] of cases) {
        await t.test(name, async () => {
            const f = fixture();
            modify(f);
            await assert.rejects(() => f.run());
            assert.equal(f.outputs['compare-macos'], undefined);
        });
    }
});

test('ジョブ一覧・注釈の API エラーを握りつぶさない', async t => {
    for (const failedCall of [1, 2]) {
        await t.test(failedCall === 1 ? 'ジョブ一覧' : '注釈', async () => {
            const f = fixture();
            f.unavailable('Release');
            const paginate = f.github.paginate;
            const error = new Error('API を取得できません');
            let calls = 0;
            f.github.paginate = async (...args) => {
                if (++calls === failedCall) {
                    throw error;
                }
                return paginate(...args);
            };
            await assert.rejects(() => f.run(), error);
            assert.equal(f.outputs['compare-macos'], undefined);
        });
    }
});

test('実際のワークフローの成果物比較で必須比較を維持する', async t => {
    const workflow = readFileSync(join(__dirname, '..', 'workflows', 'mod-template.yaml'), 'utf8')
        .replace(/\r\n/g, '\n');
    const block = workflow.split('      - name: Check Artifacts\n')[1]
        .split('\n  debug-dll-error:')[0];
    const script = block.split('        run: |\n')[1]
        .split('\n').map(line => line.replace(/^ {10}/, '')).join('\n');
    const cases = [
        { name: '全OS一致', compare: 'true', macos: 'same', success: true },
        { name: '起動不能時だけmacOS欠落を許容', compare: 'false', success: true },
        { name: '起動成功後のmacOS成果物欠落', compare: 'true', success: false },
        { name: 'macOSの差分', compare: 'true', macos: 'different', success: false },
        { name: 'macOS省略時もLinuxの差分は失敗', compare: 'false', linux: 'different', success: false },
        { name: 'Windowsの成果物欠落', compare: 'false', missing: 'windows-latest', success: false },
        { name: 'Linuxの成果物欠落', compare: 'false', missing: 'ubuntu-latest', success: false },
        { name: '比較判定の欠落', compare: '', success: false }
    ];
    for (const scenario of cases) {
        await t.test(scenario.name, () => {
            const directory = mkdtempSync(join(tmpdir(), 'elin-mod-ci-'));
            try {
                for (const image of ['windows-latest', 'ubuntu-latest', 'macos-latest']) {
                    if (image === scenario.missing || (image === 'macos-latest' && !scenario.macos)) {
                        continue;
                    }
                    const target = join(directory, 'artifacts', `build-${image}`);
                    mkdirSync(target, { recursive: true });
                    const content = image === 'macos-latest' ? scenario.macos :
                        image === 'ubuntu-latest' ? scenario.linux ?? 'same' : 'same';
                    writeFileSync(join(target, 'mod.dll'), content);
                }
                const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], {
                    cwd: directory,
                    env: { ...process.env, COMPARE_MACOS: scenario.compare },
                    encoding: 'utf8'
                });
                if (result.error) {
                    throw result.error;
                }
                assert.equal(result.status === 0, scenario.success, result.stdout + result.stderr);
                if (scenario.success && scenario.compare === 'false') {
                    assert.match(result.stdout, /::warning::/);
                }
            } finally {
                rmSync(directory, { recursive: true });
            }
        });
    }
});
