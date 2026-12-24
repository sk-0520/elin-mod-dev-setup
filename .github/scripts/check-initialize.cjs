const runnerUnavailableMessage =
    'The job was not acquired by Runner of type hosted even after multiple attempts';

module.exports = async ({ github, context, core, needs, runAttempt }) => {
    if (!Number.isSafeInteger(runAttempt) || runAttempt < 1) {
        throw new Error('実行試行番号が不正です');
    }
    const requiredJobs = [
        'preprocess', 'assembly-name', 'debug-dll-error', 'debug-dll-success', 'debug-dll'
    ];
    for (const id of requiredJobs) {
        if (needs[id]?.result !== 'success') {
            throw new Error(`必須ジョブ ${id} が成功していません: ${needs[id]?.result ?? '未取得'}`);
        }
    }

    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRunAttempt, {
        ...context.repo,
        run_id: context.runId,
        attempt_number: runAttempt,
        per_page: 100
    });

    const rows = [];
    let previousJobs;
    let compareMacos = false;
    for (const configuration of ['Debug', 'Release']) {
        for (const image of ['windows-latest', 'ubuntu-latest', 'macos-latest']) {
            const name = `Initialize (${configuration}, ${image})`;
            let matches = jobs.filter(job => job.name === name);
            let inherited = false;
            // 部分再実行で省略された構成だけ、同じ実行の直近の過去結果を確認する。
            if (matches.length === 0 && runAttempt > 1) {
                if (!previousJobs) {
                    previousJobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun, {
                        ...context.repo,
                        run_id: context.runId,
                        filter: 'all',
                        per_page: 100
                    });
                }
                const earlier = previousJobs.filter(job =>
                    job.name === name && job.run_attempt >= 1 && job.run_attempt < runAttempt);
                const latestAttempt = Math.max(0, ...earlier.map(job => job.run_attempt));
                matches = earlier.filter(job => job.run_attempt === latestAttempt);
                inherited = true;
            }
            if (matches.length !== 1) {
                throw new Error(`${name} のジョブ数が不正です: ${matches.length}`);
            }

            const job = matches[0];
            if ((!inherited && job.run_attempt !== runAttempt) ||
                !Number.isSafeInteger(job.run_attempt) || job.run_id !== context.runId ||
                job.head_sha !== context.sha || !job.labels.includes(image) ||
                job.status !== 'completed') {
                throw new Error(`${name} の実行情報が一致しないか、完了していません`);
            }

            if (inherited && job.conclusion !== 'success') {
                throw new Error(`${name} の過去の非成功結果は引き継げません: ${job.conclusion}`);
            }
            if (job.conclusion === 'success') {
                rows.push([name, inherited ? `成功（試行 ${job.run_attempt} から引き継ぎ）` : '成功']);
                if (image === 'macos-latest' && configuration === 'Release') {
                    compareMacos = true;
                }
                continue;
            }

            // cancelled だけでは手動取消と区別できないため、未実行と原因の両方を確認する。
            if (image === 'macos-latest' && job.conclusion === 'cancelled' &&
                Array.isArray(job.steps) && job.steps.length === 0 &&
                job.runner_id === 0 && job.runner_name === '') {
                const checkId = job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1];
                if (!checkId) {
                    throw new Error(`${name} のチェック情報が取得できません`);
                }
                const annotations = await github.paginate(github.rest.checks.listAnnotations, {
                    ...context.repo,
                    check_run_id: Number(checkId),
                    per_page: 100
                });
                const failures = annotations.filter(annotation => annotation.annotation_level === 'failure');
                if (failures.length > 0 &&
                    failures.every(annotation => annotation.message === runnerUnavailableMessage)) {
                    core.warning(`${name}: ランナーを取得できなかったため、この構成の検証を省略します`);
                    rows.push([name, 'ランナー未取得（警告）']);
                    continue;
                }
            }

            throw new Error(`${name} が成功していません: ${job.conclusion}`);
        }
    }

    core.setOutput('compare-macos', String(compareMacos));
    await core.summary
        .addHeading('初期化・ビルド判定')
        .addTable([
            [{ data: 'ジョブ', header: true }, { data: '判定', header: true }],
            ...rows
        ])
        .write();
};
