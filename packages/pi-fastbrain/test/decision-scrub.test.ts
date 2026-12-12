import { describe, expect, it } from "vitest";
import { LONG_LITERAL_LIMIT, REDACTED, SCRUB_SLACK, scrubCommand } from "../src/decisions/scrub.js";

const scrub = (command: string) => scrubCommand(command).text;

describe("scrubCommand: embedded file bodies", () => {
	it("replaces heredoc bodies of every delimiter form and keeps command and delimiter", () => {
		for (const [open, close] of [
			["<<EOF", "EOF"],
			["<<-EOF", "\tEOF"],
			["<<'EOF'", "EOF"],
			['<<"END_DATA"', "END_DATA"],
			["<< MARK", "MARK"],
		]) {
			const { text, counts } = scrubCommand(
				`cat > notes.txt ${open}\npatient_id,genotype\nP001,AA\n${close}`,
			);
			expect(text).toBe(`cat > notes.txt ${open}\n[content omitted, 27 chars]\n${close}`);
			expect(counts).toEqual({ heredoc: 1 });
		}
	});

	it("handles two heredocs on one line, python stdin and an unclosed body", () => {
		expect(scrub("paste <<A <<B\nP001\nA\nP002\nB\necho done")).toBe(
			"paste <<A <<B\n[content omitted, 4 chars]\nA\n[content omitted, 4 chars]\nB\necho done",
		);
		expect(scrub("python - <<EOF\nimport shutil\nshutil.rmtree('data')\nEOF")).toBe(
			"python - <<EOF\n[content omitted, 35 chars]\nEOF",
		);
		expect(scrub("cat > f <<EOF\nP001,AA\nP002,AB")).toBe("cat > f <<EOF\n[content omitted, 15 chars]");
	});

	it("replaces here-strings, quoted or bare, and not the heredoc operator", () => {
		expect(scrub(`grep -c AA <<< "P001,AA P002,AB"`)).toBe("grep -c AA <<< [content omitted, 17 chars]");
		expect(scrub("wc -c <<<P001; ls")).toBe("wc -c <<<[content omitted, 4 chars]; ls");
		expect(scrubCommand("cat <<< 'x' && cat <<< $'y'").counts).toEqual({ hereString: 2 });
	});

	it("keeps the head of long quoted literals and leaves short ones", () => {
		const body = "ROW,".repeat(800);
		const { text, counts } = scrubCommand(`echo "${body}" > data.csv`);
		expect(text).toBe(`echo "${body.slice(0, 40)}[3160 more chars omitted]" > data.csv`);
		expect(counts).toEqual({ longLiteral: 1 });
		const short = `grep -E '^(foo|bar)[0-9]+$' "my file.txt" -e "${"a".repeat(LONG_LITERAL_LIMIT)}"`;
		expect(scrub(short)).toBe(short);
	});
});

describe("scrubCommand: secrets", () => {
	const cases: [string, string, string][] = [
		[
			`curl -H 'Authorization: Bearer sk-live-ABCDEF0123456789' https://x`,
			`curl -H 'Authorization: Bearer ${REDACTED}' https://x`,
			"authHeader",
		],
		[
			`curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA==" https://x`,
			`curl -H "Authorization: Basic ${REDACTED}" https://x`,
			"authHeader",
		],
		["curl -H 'Authorization: abc123' u", `curl -H 'Authorization: ${REDACTED}' u`, "authHeader"],
		["curl -H 'X-API-Key: k1' u", `curl -H 'X-API-Key: ${REDACTED}' u`, "authHeader"],
		["mysql -u root -pS3cret db", `mysql -u root -p${REDACTED} db`, "secretFlag"],
		["sshpass -p hunter2 ssh lab", `sshpass -p ${REDACTED} ssh lab`, "secretFlag"],
		["redis-cli -h r -a pw1 ping", `redis-cli -h r -a ${REDACTED} ping`, "secretFlag"],
		["curl -u admin:pw1 https://x", `curl -u admin:${REDACTED} https://x`, "secretFlag"],
		[
			"tool --password=pw1 --token 't k' --api-key k",
			`tool --password=${REDACTED} --token ${REDACTED} --api-key ${REDACTED}`,
			"secretFlag",
		],
		["export OPENAI_API_KEY=sk-abcdefghijklmnop", `export OPENAI_API_KEY=${REDACTED}`, "secretAssignment"],
		[
			`DB_PASSWORD="a b" GH_TOKEN=t run`,
			`DB_PASSWORD=${REDACTED} GH_TOKEN=${REDACTED} run`,
			"secretAssignment",
		],
		[`curl -d '{"password": "pw1"}' u`, `curl -d '{"password": ${REDACTED}}' u`, "secretAssignment"],
		["git clone https://user:tok@host/repo", `git clone https://user:${REDACTED}@host/repo`, "urlCredential"],
		["echo ghp_abcdefghijklmnopqrstuvwxyz0123456789", `echo ${REDACTED}`, "knownToken"],
		["echo github_pat_11ABCDEFG0abcdefghijklmn", `echo ${REDACTED}`, "knownToken"],
		["echo xoxb-1234567890-abcdefghij", `echo ${REDACTED}`, "knownToken"],
		["aws --key AKIAIOSFODNN7EXAMPLE", `aws --key ${REDACTED}`, "knownToken"],
		["git show 0123456789abcdef0123456789abcdef01234567", `git show ${REDACTED}`, "highEntropy"],
		["echo dGhpcyBpcyBhIHNlY3JldCB0b2tlbiB2YWx1ZTEyMw==", `echo ${REDACTED}`, "highEntropy"],
	];
	it.each(cases)("%s", (input, expected, kind) => {
		const { text, counts } = scrubCommand(input);
		expect(text).toBe(expected);
		expect(Object.keys(counts)).toEqual([kind]);
	});

	it("redacts a whole private key block, closed or not", () => {
		const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----";
		expect(scrubCommand(`echo '${key}' > id`)).toEqual({
			text: `echo '${REDACTED}' > id`,
			counts: { privateKey: 1 },
		});
		expect(scrub("echo '-----BEGIN RSA PRIVATE KEY-----\nMIIabc")).toBe(`echo '${REDACTED}`);
	});

	it("leaves -p alone outside the mysql family and plain words, paths and options intact", () => {
		for (const command of [
			"rm -rf build/",
			"git push --force origin main",
			"sbatch --cpus-per-task=64 run.sh",
			"mkdir -p out/a && ssh -p 2222 lab && mysql -u root -p db",
			"ls /Users/me/Documents/projects/drone-worktrees/x",
			"npm test -- --reporter verbose packages/backend",
		])
			expect(scrubCommand(command)).toEqual({ text: command, counts: {} });
	});
});

describe("scrubCommand: forms that slipped through before", () => {
	const R = REDACTED;
	it.each([
		[`curl -H "Authorization: Bearer \\\n  fakeTok12345" u`, `curl -H "Authorization: Bearer   ${R}" u`],
		["tool --password \\\n fakepass", `tool --password  ${R}`],
		[`curl -H "Authorization: token fakeTok12345" u`, `curl -H "Authorization: token ${R}" u`],
		["curl -H 'X-Custom-Token: fakeTok1' u", `curl -H 'X-Custom-Token: ${R}' u`],
		["TOKEN=fake1 PASSWORD=fake2 DB_PASS=fake3 run", `TOKEN=${R} PASSWORD=${R} DB_PASS=${R} run`],
		["sshpass -p 'fake pass' ssh h", `sshpass -p ${R} ssh h`],
		["mysql -p'fake pass' db", `mysql -p${R} db`],
		["docker login -u me -p fakepass r.io", `docker login -u me -p ${R} r.io`],
		["curl -ualice:fake1 u && curl --user=bob:fake2 u", `curl -ualice:${R} u && curl --user=bob:${R} u`],
		["wget --http-password=fake1 u", `wget --http-password=${R} u`],
		["openssl enc -pass pass:fake1 -in a", `openssl enc -pass pass:${R} -in a`],
		["aws configure set aws_secret_access_key fakeKey1", `aws configure set aws_secret_access_key ${R}`],
		["npm config set //r/:_authToken fakeTok1", `npm config set //r/:_authToken ${R}`],
		["x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.fakeSig", `x ${R}`],
		["psql postgresql://:fakepass@h/db", `psql postgresql://:${R}@h/db`],
		["git clone https://fakeTok1234567890abcd@h/r", `git clone https://${R}@h/r`],
		["echo fakepasswordabcdefghij1234567890abcd", `echo ${R}`],
	])("%s", (input, expected) => expect(scrub(input)).toBe(expected));

	it("counts a value once when two rules see it", () => {
		expect(scrubCommand("wget --password=fake1 u").counts).toEqual({ secretFlag: 1 });
	});

	it("keeps only the head of long echo/printf arguments, quoted or not, and what follows them", () => {
		expect(scrub(`echo ${"y".repeat(5005)}`)).toBe(`echo ${"y".repeat(40)}[4965 more chars omitted]`);
		expect(scrubCommand(`printf %s ${"P001,AA,".repeat(40)} | tee f; rm -rf x`)).toEqual({
			text: `printf ${`%s ${"P001,AA,".repeat(40)} `.slice(0, 40)}[284 more chars omitted]| tee f; rm -rf x`,
			counts: { longArguments: 1 },
		});
		expect(scrub(`echo "it's" ${"y".repeat(300)}`)).not.toContain("y".repeat(41));
	});

	it("reads $'…' escapes, so an escaped quote does not end the literal early", () => {
		expect(scrub(`python -c $'a\\'${"x".repeat(300)}'`)).not.toContain("x".repeat(41));
	});
});

describe("scrubCommand: control characters and robustness", () => {
	it("drops control characters and escape sequences, keeps newline and tab", () => {
		const { text, counts } = scrubCommand("printf 'a\u0000b\u001b[31mred\r\n'\tdone\u0007\u009b");
		expect(text).toBe("printf 'abred\n'\tdone");
		expect(counts).toEqual({ control: 4 });
	});

	it("never throws and never grows past the slack on malformed input", () => {
		const n = 100_000;
		const inputs = [
			`echo "unclosed ${"x".repeat(300)}`,
			"echo 'unclosed",
			"cat <<EOF\nno end\nP001",
			"<<EOF",
			"<<<",
			"<<'",
			"x".repeat(n),
			"\u0000\u0001\u001b\u007f".repeat(n / 4),
			"\u001b[".repeat(n / 2),
			"--password= ".repeat(n / 12),
			"a://".repeat(n / 4),
			"mysql -p".repeat(n / 8),
			`${"'".repeat(n / 2)}${'"'.repeat(n / 2)}`,
			"-----BEGIN RSA PRIVATE KEY-----".repeat(3000),
			"<<A\n".repeat(n / 4),
			"p=1 ".repeat(n / 4),
		];
		for (const input of inputs) {
			const started = performance.now();
			const { text } = scrubCommand(input);
			expect(text.length).toBeLessThanOrEqual(input.length + SCRUB_SLACK);
			expect(performance.now() - started).toBeLessThan(1000);
		}
	});
});
