# Benchmark: SWE-bench Lite

Not run yet. This page is written by the benchmark script with the pass rate and the cost per task.

Reproduce: `npm run benchmark -- --n 25 --model sonnet`

It needs Claude logged in (it spends plan or API budget), git, and network. Scoring uses the official SWE-bench harness, so it also needs Docker and `pip install swebench`. Add `--skip-eval` to build the patches without scoring them.
