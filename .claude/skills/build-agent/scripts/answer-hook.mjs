// answer-hook.mjs: test-only AskUserQuestion auto-answer hook (blueprint 001, §8.5).
// Node.js >= 18, ES module, built-ins only. Registered only by `builder.mjs scenario-run`, only inside the sandbox.
// Usage: node answer-hook.mjs <answers json file>
// The answers file holds {"<question text substring>": "<option label>"}.
import fs from 'node:fs';

function main() {
  try {
    const answersFile = process.argv[2];
    const answers = JSON.parse(fs.readFileSync(answersFile, 'utf8'));
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const questions = input && input.tool_input && Array.isArray(input.tool_input.questions)
      ? input.tool_input.questions
      : [];
    if (questions.length === 0) return;

    const keys = Object.keys(answers);
    const chosen = {};
    for (const q of questions) {
      const text = String(q && q.question !== undefined ? q.question : '');
      const key = keys.find((k) => text.includes(k));
      if (key === undefined) return; // not every question answered: print nothing
      chosen[text] = answers[key];
    }

    const out = {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { questions, answers: chosen },
      },
    };
    process.stdout.write(JSON.stringify(out));
  } catch {
    // Print nothing; the question stays unanswered.
  } finally {
    process.exitCode = 0;
  }
}

main();
