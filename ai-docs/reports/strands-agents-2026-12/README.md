# Strands Agents and claudish

- `report.md`: what Strands Agents is, how to connect it to claudish, and the test results.
- `runs/local/`: test scripts and outputs on local models.
- `runs/cloud/`: test scripts and outputs on cloud models, and the DeepSeek item order test.

The scripts are the ones that ran. `<claudish>`, `<proofs>` and `<venv>` stand for local folders, so set your own paths before you run them. The local scripts ran before claudish 15.5.0 and pass a dummy key. With 15.5.0 or later, pass `CLAUDISH_SERVE_TOKEN` as `api_key`.
