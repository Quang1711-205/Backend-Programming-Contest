const { exec } = require('child_process');
const fs   = require('fs').promises;
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const TEMP_DIR = process.env.JUDGE_TEMP_DIR
    || (process.platform === 'win32' ? 'C:/judge_temp' : '/tmp/judge_temp');

const MAX_CODE_SIZE = 500 * 1024;

function log(level, jobId, msg, extra) {
    const ts     = new Date().toISOString();
    const job    = jobId ? `[${jobId.slice(0,8)}]` : '[--------]';
    const prefix = `${ts} ${level} ${job}`;
    if (extra !== undefined) {
        console.log(`${prefix} ${msg}`, typeof extra === 'string' ? extra : JSON.stringify(extra, null, 2));
    } else {
        console.log(`${prefix} ${msg}`);
    }
}

// ✅ Fix Bug 2: đơn giản, không replace thủ công
function toDockerPath(winPath) {
    if (process.platform !== 'win32') return winPath;
    return winPath.replace(/\\/g, '/');
}

(async () => {
    try {
        await fs.rm(TEMP_DIR, { recursive: true, force: true });
        await fs.mkdir(TEMP_DIR, { recursive: true });
        console.log(`✅ Temp directory cleaned: ${TEMP_DIR}`);
    } catch (e) {
        console.error(`❌ Temp cleanup error: ${e.message}`);
    }
})();

const LANGUAGE_CONFIGS = {
    python: {
        image:       'code-judge-python:latest',
        extension:   '.py',
        runCmd:      (filename) => `python3 /code/${filename}`,
        needCompile: false,
    },
    java: {
        image:       'code-judge-java:latest',
        extension:   '.java',
        compileCmd:  (filename) => `javac /code/${filename}`,
        runCmd:      (className) => `java -cp /code ${className}`,
        needCompile: true,
    },
    cpp: {
        image:       'code-judge-cpp:latest',
        extension:   '.cpp',
        compileCmd:  (filename) => `g++ -o /code/program /code/${filename} -std=c++17 -O2`,
        runCmd:      () => '/code/program',
        needCompile: true,
    },
};

// ✅ Fix Bug 3: log và trả về stdout khi compile fail
function executeDocker(command, timeout = 5000, jobId = '') {
    log('🐳', jobId, `Docker CMD:\n  ${command}`);
    const start = Date.now();
    return new Promise((resolve, reject) => {
        exec(command, { timeout }, (error, stdout, stderr) => {
            const elapsed = Date.now() - start;
            if (error) {
                if (error.killed) {
                    log('⏱ ', jobId, `Docker TIMEOUT after ${elapsed}ms`);
                    reject({ type: 'timeout', message: 'Time Limit Exceeded' });
                } else {
                    log('💥', jobId, `Docker ERROR after ${elapsed}ms`, {
                        code:   error.code,
                        stdout: stdout?.slice(0, 500),  // ← javac errors ở đây
                        stderr: stderr?.slice(0, 500),
                    });
                    // ✅ stdout trước vì "2>&1" redirect javac errors vào stdout
                    reject({ type: 'runtime', message: stdout || stderr || error.message });
                }
            } else {
                log('✅', jobId, `Docker OK in ${elapsed}ms`);
                resolve({ stdout, stderr });
            }
        });
    });
}

function normalizeOutput(str) {
    return str.trim().replace(/\r\n/g, '\n').replace(/\s+$/gm, '').replace(/\n+/g, '\n');
}

function unescapeCode(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r');
}

async function judgeSubmission({
    code, language, testCases, subtasks,
    timeLimitS, memoryLimitMb, scorePerTest,
}) {
    const jobId = uuidv4();

    log('🚀', jobId, `=== START JUDGE ===`);
    log('📋', jobId, `Lang: ${language} | Tests: ${testCases?.length} | Subtasks: ${subtasks?.length} | TL: ${timeLimitS}s | ML: ${memoryLimitMb}MB`);

    if (!code || code.trim().length === 0) throw new Error('Code không được rỗng');
    if (Buffer.byteLength(code, 'utf8') > MAX_CODE_SIZE) throw new Error('Code quá lớn (tối đa 500KB)');

    const normalizedLang = language.toLowerCase();
    const config = LANGUAGE_CONFIGS[normalizedLang];
    if (!config) throw new Error(`Unsupported language: ${language}`);

    // ✅ Fix Bug 2: dùng path.join thay vì nối string thủ công
    const jobDir = path.join(TEMP_DIR, jobId);
    log('📁', jobId, `jobDir = ${jobDir}`);

    try {
        await fs.mkdir(jobDir, { recursive: true });
        log('📁', jobId, `mkdir OK`);
    } catch (e) {
        log('❌', jobId, `mkdir FAILED: ${e.message}`);
        throw e;
    }

    let filename  = `main${config.extension}`;
    let className = 'Main';
    if (normalizedLang === 'java') {
        const match = code.match(/public\s+class\s+(\w+)/);
        if (match) {
            className = match[1];
            filename  = `${className}.java`;
        }
        log('☕', jobId, `Java className = ${className}, filename = ${filename}`);
    }

    const codeFilePath = path.join(jobDir, filename);
    try {
        await fs.writeFile(codeFilePath, unescapeCode(code));
        log('📝', jobId, `Code written to: ${codeFilePath}`);
    } catch (e) {
        log('❌', jobId, `Write code FAILED: ${e.message}`);
        throw e;
    }

    try {
        log('🔍', jobId, `Checking Docker availability...`);
        await executeDocker('docker info --format "{{.ServerVersion}}"', 5000, jobId);
        log('✅', jobId, `Docker is running`);
    } catch (e) {
        throw new Error(`Docker không khả dụng: ${e.message}`);
    }

    try {
        if (config.needCompile) {
            log('🔨', jobId, `Compiling ${filename}...`);
            const mountPath = toDockerPath(jobDir);
            log('📂', jobId, `Docker mount path: ${mountPath}`);

            const compileCmd = `docker run --rm --memory="256m" --cpus="1" --network none -v "${mountPath}:/code" ${config.image} sh -c "${config.compileCmd(filename)} 2>&1"`;

            try {
                const compileResult = await executeDocker(compileCmd, 20000, jobId);
                log('✅', jobId, `Compile SUCCESS`);
                if (compileResult.stdout) log('📄', jobId, `Compile output: ${compileResult.stdout.slice(0,300)}`);
            } catch (err) {
                log('❌', jobId, `Compile FAILED: ${err.message?.slice(0, 500)}`);
                return buildCompileError(subtasks, err.message);
            }
        }

        const testResults = [];
        let maxTime = 0;

        for (let i = 0; i < testCases.length; i++) {
            const tc = testCases[i];
            log('🧪', jobId, `--- Test ${i + 1}/${testCases.length} ---`);

            const input    = unescapeCode(tc.input_data     || '');
            const expected = unescapeCode(tc.expected_output || '');

            // ✅ Fix Bug 1: dùng path.join
            const inputPath = path.join(jobDir, 'input.txt');
            await fs.writeFile(inputPath, input);
            log('📥', jobId, `Input: ${JSON.stringify(input.slice(0, 100))}`);
            log('📤', jobId, `Expected: ${JSON.stringify(expected.slice(0, 100))}`);

            const runCmd    = normalizedLang === 'java'
                ? config.runCmd(className)
                : config.runCmd(filename);
            const mountPath = toDockerPath(jobDir);

            const dockerRunCmd = [
                'docker run --rm',
                `--memory="${memoryLimitMb}m"`,
                '--cpus="1"',
                '--network none',
                '--pids-limit 64',
                `-v "${mountPath}:/code"`,
                config.image,
                `sh -c "${runCmd} < /code/input.txt 2>/dev/null"`,
            ].join(' ');

            let status       = 'wrong_answer';
            let actualOutput = '';
            let execTime     = 0;

            try {
                const t0     = Date.now();
                const result = await executeDocker(dockerRunCmd, Math.ceil(timeLimitS * 1000) + 2000, jobId);
                execTime     = Date.now() - t0;
                actualOutput = result.stdout;

                const normActual   = normalizeOutput(actualOutput);
                const normExpected = normalizeOutput(expected);
                status = normActual === normExpected ? 'passed' : 'wrong_answer';

                log(status === 'passed' ? '✅' : '❌', jobId, `Test ${i+1}: ${status.toUpperCase()} in ${execTime}ms`);
                if (status === 'wrong_answer') {
                    log('🔍', jobId, `  Actual  : ${JSON.stringify(normActual.slice(0, 200))}`);
                    log('🔍', jobId, `  Expected: ${JSON.stringify(normExpected.slice(0, 200))}`);
                }
            } catch (err) {
                execTime = timeLimitS * 1000;
                status   = err.type === 'timeout' ? 'timeout' : 'runtime_error';
                log('💥', jobId, `Test ${i+1}: ${status.toUpperCase()} — ${err.message}`);
            }

            maxTime = Math.max(maxTime, execTime);
            testResults.push({
                test_case_id:      tc.test_case_id,
                subtask_id:        tc.subtask_id || null,
                is_sample:         tc.is_sample,
                status,
                actual_output:     actualOutput,
                execution_time_ms: execTime,
                memory_used_mb:    null,
            });
        }

        const finalResult = calculateScore({ testResults, subtasks, scorePerTest, maxTime });
        log('🏁', jobId, `=== DONE === verdict=${finalResult.verdict} score=${finalResult.score} time=${maxTime}ms`);
        return finalResult;

    } finally {
        await cleanup(jobDir, jobId);
    }
}

function calculateScore({ testResults, subtasks, scorePerTest, maxTime }) {
    let totalScore    = 0;
    let subtaskScores = [];
    let verdict       = 'wrong_answer';
 
    if (subtasks && subtasks.length > 0) {
        // IOI subtask mode
        subtaskScores = subtasks.map((st) => {
            const stTests   = testResults.filter(r => r.subtask_id === st.subtask_id);
            if (stTests.length === 0) return { subtask_id: st.subtask_id, score: 0 };
            const allPassed = stTests.every(r => r.status === 'passed');
            return {
                subtask_id: st.subtask_id,
                score:      allPassed ? st.score : 0,
                passed:     stTests.filter(r => r.status === 'passed').length,
                total:      stTests.length,
            };
        });
        totalScore = subtaskScores.reduce((sum, s) => sum + s.score, 0);
    } else {
        // Per-test mode: score = số test AC × score_per_test
        const passedCount = testResults.filter(r => r.status === 'passed').length;
        totalScore        = passedCount * (scorePerTest || 0);
        subtaskScores     = [];
 
        log('📊', '', `Score: ${passedCount} tests passed × ${scorePerTest}đ = ${totalScore}đ`);
    }
 
    const allPassed = testResults.length > 0 && testResults.every(r => r.status === 'passed');
    if (allPassed)                                         verdict = 'accepted';
    else if (testResults.some(r => r.status === 'compile_error')) verdict = 'compile_error';
    else if (testResults.some(r => r.status === 'runtime_error')) verdict = 'runtime_error';
    else if (testResults.some(r => r.status === 'timeout'))       verdict = 'timeout';
    else                                                           verdict = 'wrong_answer';
 
    return {
        verdict,
        score:           totalScore,
        subtaskScores:   subtaskScores.map(s => s.score),
        subtaskDetails:  subtaskScores,
        testResults,
        executionTimeMs: maxTime,
        compileError:    null,
    };
}

function buildCompileError(subtasks, errorMsg) {
    return {
        verdict:         'compile_error',
        score:           0,
        subtaskScores:   (subtasks || []).map(() => 0),
        subtaskDetails:  [],
        testResults:     [],
        executionTimeMs: 0,
        compileError:    errorMsg,
    };
}

async function cleanup(jobDir, jobId) {
    try {
        await fs.rm(jobDir, { recursive: true, force: true });
        log('🧹', jobId, `Cleaned up: ${jobDir}`);
    } catch (e) {
        log('⚠️ ', jobId, `Cleanup failed: ${e.message}`);
    }
}

module.exports = { judgeSubmission, calculateScore, LANGUAGE_CONFIGS };