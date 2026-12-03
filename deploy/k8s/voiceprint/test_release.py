"""Exercise Node01's release entry point using local stand-ins for cloud commands."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SCRIPTS = Path(__file__).resolve().parent
SHA = "a" * 40
DIGEST = "sha256:" + "d" * 64
REPO = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"

STUB = r'''#!/usr/bin/env python3
import json, os, pathlib, sys, time
tool = pathlib.Path(sys.argv[0]).name
args = sys.argv[1:]
base = pathlib.Path(os.environ["FAKE_ROOT"])
sha = "a" * 40
digest = "sha256:" + "d" * 64
repo = os.environ["HUAHUO_TEST_ACR_REPOSITORY"]
pool = "np-stable"
scenario = os.getenv("SCENARIO")
if tool == "git":
    args = args[2:]
    if args[0] == "remote": print("git@github.com:kyriswu/huahuo-server.git")
    elif args[0] == "ls-remote": print(("b"*40 if scenario == "moved" else sha) + "\trefs/heads/test")
    elif args[0] == "rev-parse": print(sha)
    elif args[0] not in ("fetch","archive"): sys.exit(1)
elif tool == "flock":
    pass
elif tool == "docker":
    if "build" in args:
        sys.stdin.buffer.read()
        assert repo + ":voiceprint-" + sha in args
        pathlib.Path(args[args.index("--metadata-file")+1]).write_text(json.dumps({"containerimage.digest":digest}))
        with (base/"calls").open("a") as f: print("build",file=f)
    elif "imagetools" in args: print(digest)
    else: sys.exit(1)
elif tool == "kubectl":
    assert args[:2] == ["--context=ack-test", "--namespace=ns-applications"]
    args=args[2:]
    if args[0]=="rollout": pass
    elif args[:2]==["get","pods"]:
        print(json.dumps({"items":[{"metadata":{},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]},"spec":{"nodeName":"node01"}}]}))
    elif args[:2]==["get","node"]:
        print(json.dumps({"spec":{},"status":{"conditions":[{"type":"Ready","status":"True"}]},"metadata":{"labels":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"amd64","kubernetes.io/os":"linux"}}}))
    elif args[:2]==["get","deployment"]:
        if args[2] in ("huahuo-api","huahuo-worker"):
            spec={"containers":[{"name":args[2][7:],"image":repo+"@"+digest}]}
        elif args[2]=="huahuo-voiceprint":
            spec={"containers":[{"name":"voiceprint","image":repo+"@"+digest}],"nodeSelector":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"amd64"}}
        else:
            spec={"nodeSelector":{"alibabacloud.com/nodepool-id":pool if scenario=="wrong_pool" else "np-inference"}}
        print(json.dumps({"metadata":{"generation":5},"status":{"observedGeneration":5,"readyReplicas":1,"updatedReplicas":1},"spec":{"template":{"spec":spec}}}))
    elif args[:2]==["get","secret"]:
        if (base/"exists").exists(): print("secret/huahuo-voiceprint")
    elif args[0]=="create":
        doc=json.load(sys.stdin)
        assert doc["metadata"]=={"name":"huahuo-voiceprint","namespace":"ns-applications"}
        assert len(doc["stringData"]["VOICEPRINT_API_TOKEN"]) == 64
        (base/"exists").touch(exist_ok=False)
        with (base/"calls").open("a") as f: print("create-token",file=f)
    elif args[0]=="apply":
        f=pathlib.Path(args[args.index("-f")+1]); data=f.read_text()
        assert "huahuo-voiceprint" in data
        if f.stem=="Deployment":
            assert repo+"@"+digest in data and "kubernetes.io/arch: amd64" in data and pool in data
        if "--dry-run=server" not in args:
            with (base/"calls").open("a") as log: print("apply-"+f.stem,file=log)
    elif args[0]=="port-forward":
        print("Forwarding from 127.0.0.1:12222 -> 8000",flush=True)
        time.sleep(25)
    else: sys.exit(1)
elif tool == "curl":
    if args[-1].endswith("/readyz"): print('{"status":"ready","dimension":192,"modelId":"model-1"}')
    else:
        pathlib.Path(args[args.index("-o")+1]).write_text('{"code":"unauthorized"}')
        print("200" if scenario=="open" else "401",end="")
else: sys.exit(1)
'''


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "stub"
        stub.write_text(STUB)
        stub.chmod(0o755)
        for tool in ("git", "kubectl", "docker", "curl", "flock"):
            (bin_dir / tool).symlink_to(stub)
        shutil.copy(SCRIPTS / "release-from-node01.sh", self.root)
        shutil.copy(SCRIPTS / "render.py", self.root)
        shutil.copy(SCRIPTS.parents[2] / "services/voiceprint/k8s.yaml", self.root)
        self.env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
                        FAKE_ROOT=str(self.root), HUAHUO_TEST_SOURCE_CHECKOUT=str(self.root),
                        HUAHUO_TEST_ACK_CONTEXT="ack-test", HUAHUO_TEST_ACR_REPOSITORY=REPO,
                        HUAHUO_TEST_ACK_STATE_DIR=str(self.root / "state"))

    def release(self, scenario=""):
        return subprocess.run(["bash", str(self.root / "release-from-node01.sh"), SHA], text=True,
                              capture_output=True, timeout=20, env=dict(self.env, SCENARIO=scenario))

    def test_fixed_command_reads_sha_as_data(self):
        example = (SCRIPTS / "README.md").read_text().split("```bash\n", 1)[1].split("\n```", 1)[0]
        executable = "/bin/bash /opt/huahuo-test-ack/control/voiceprint/release-from-node01.sh"
        example = example.replace(executable, "/bin/echo")
        command = self.root / "saved-command.sh"
        command.write_text(example.replace("{{sha}}", SHA))
        good = subprocess.run(["bash", str(command)], text=True, capture_output=True)
        self.assertEqual((good.returncode, good.stdout.strip()), (0, SHA))
        command.write_text(example.replace("{{sha}}", SHA + "\nsecond-argument"))
        bad = subprocess.run(["bash", str(command)], cwd=self.root, text=True, capture_output=True)
        self.assertNotEqual(bad.returncode, 0)

    def test_success_and_retry(self):
        for _ in range(2):
            result = self.release()
            if result.returncode:
                self.fail((result.stderr, [path.read_text() for path in self.root.glob("state/voiceprint/verify.*")]))
            self.assertEqual(json.loads(result.stdout), {"version": 1, "sha": SHA, "digest": DIGEST, "status": "deployed"})
            self.assertEqual(result.stderr, "")
        calls = (self.root / "calls").read_text().splitlines()
        self.assertEqual(calls, ["build", "create-token"] + ["apply-NetworkPolicy", "apply-Service", "apply-Deployment"] * 2)

    def test_refuses_stale_sha_or_demand_pool_before_build(self):
        for scenario in ("moved", "wrong_pool"):
            self.assertNotEqual(self.release(scenario).returncode, 0)
            self.assertFalse((self.root / "calls").exists())

    def test_open_api_does_not_emit_a_receipt(self):
        result = self.release("open")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
