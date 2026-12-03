"""Offline release and bootstrap exercises; never read cloud config or credentials."""

import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

SCRIPTS = Path(__file__).resolve().parent
SHA = "a" * 40
DIGEST = "sha256:" + "d" * 64
REPO = "huahuoai-docker-hub-registry-vpc.cn-beijing.cr.aliyuncs.com/huahuo/huahuo-server"

STUB = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
tool=pathlib.Path(sys.argv[0]).name
args=sys.argv[1:]
base=pathlib.Path(os.environ["FAKE_ROOT"])
scenario=os.getenv("SCENARIO")
sha="a"*40
digest="sha256:"+"d"*64
repo=os.environ["HUAHUO_TEST_ACR_REPOSITORY"]
pool="np-stable"
def record(line):
    with (base/"calls").open("a") as f: print(line,file=f)
if tool=="git":
    args=args[2:]
    if args[0]=="remote": print("git@github.com:kyriswu/huahuo-server.git")
    elif args[0]=="ls-remote": print(("b"*40 if scenario=="moved" else sha)+"\trefs/heads/test")
    elif args[0]=="rev-parse": print(sha)
    elif args[0] not in ("fetch","archive"): sys.exit(1)
elif tool=="flock":
    pass
elif tool=="docker":
    if "build" in args:
        sys.stdin.buffer.read()
        assert repo+":voiceprint-"+sha in args
        pathlib.Path(args[args.index("--metadata-file")+1]).write_text(json.dumps({"containerimage.digest":digest})); record("build")
    elif "imagetools" in args: print("Name: image\nMediaType: manifest\nDigest: "+("sha256:"+ "0"*64 if scenario=="bad_digest" else digest))
    else: sys.exit(1)
elif tool=="kubectl":
    if args[0].startswith("--kubeconfig="):
        assert args[1]=="--context=huahuo-server-test" and args[2]=="config"
        print("https://fixed-test.invalid");sys.exit()
    assert args[:2]==["--context=ack-test","--namespace=ns-applications"]
    args=args[2:]
    if args[:2]==["auth","can-i"]:
        assert args[2] in ("get","list","patch") and "secret" not in args[3]
        sys.exit(int(scenario=="denied" and args[2]=="patch"))
    elif args[0]=="config": print("https://fixed-test.invalid")
    elif args[:2]==["get","serviceaccount"]: pass
    elif args[:2]==["get","pods"]:
        print(json.dumps({"items":[{"metadata":{},"status":{"phase":"Running","conditions":[{"type":"Ready","status":"True"}]},"spec":{"nodeName":"business-01"}}]}))
    elif args[:2]==["get","node"]:
        print(json.dumps({"spec":{},"status":{"conditions":[{"type":"Ready","status":"True"}]},"metadata":{"labels":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"arm64","kubernetes.io/os":"linux"}}}))
    elif args[:2]==["get","deployment"]:
        if args[2]=="funasr-cpu": print("np-demand");sys.exit()
        if args[2] in ("huahuo-api","huahuo-worker"):
            spec={"containers":[{"name":args[2][7:],"image":repo+"@"+digest}]}
        elif args[2]=="huahuo-voiceprint":
            spec={"containers":[{"name":"voiceprint","image":repo+"@"+digest,"startupProbe":{"exec":{"command":["/v1/embeddings 401"]}}}],"nodeSelector":{"alibabacloud.com/nodepool-id":pool,"kubernetes.io/arch":"amd64" if scenario=="wrong_arch" else "arm64"}}
        else: sys.exit(1)
        print(json.dumps({"metadata":{"generation":5},"status":{"observedGeneration":5,"replicas":1,"readyReplicas":1,"updatedReplicas":1,"availableReplicas":1},"spec":{"replicas":1,"template":{"spec":spec}}}))
    elif args[0]=="get" and "/huahuo-voiceprint" in args[1] and args[-2:]==["-o","name"]:
        if "--ignore-not-found" in args and not (base/args[1].split("/")[0]).exists(): sys.exit()
        if scenario=="missing": sys.exit(1)
        print(args[1])
    elif args[0]=="create":
        source=args[args.index("-f")+1]
        if source=="-":
            doc=json.load(sys.stdin)
            assert doc["metadata"]=={"name":"huahuo-voiceprint","namespace":"ns-applications"}
            assert len(doc["stringData"]["VOICEPRINT_API_TOKEN"])==64
            if (base/"secret").exists(): print("Error (AlreadyExists)",file=sys.stderr);sys.exit(1)
            (base/"secret").touch(); record("create-token")
        else:
            f=pathlib.Path(source)
            if f.stem=="Deployment": assert "  replicas: 0\n" in f.read_text()
            (base/f.stem).touch(); record("create-"+f.stem)
    elif args[0]=="apply":
        f=pathlib.Path(args[args.index("-f")+1]);content=f.read_text()
        if f.stem=="rbac":
            assert "ClusterRole" not in content and "secrets" not in content and '"*"' not in content
            assert content.count("resourceNames: [huahuo-voiceprint]")==3
            assert content.count("verbs: [get, patch]")==3
        elif f.stem=="Deployment":
            assert repo+"@"+digest in content and "kubernetes.io/arch: arm64" in content and pool in content
        if "--dry-run=server" not in args: record("apply-"+f.stem)
    else: sys.exit(1)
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
        for tool in ("git", "kubectl", "docker", "flock"):
            (bin_dir / tool).symlink_to(stub)
        self.env = dict(os.environ, PATH=str(bin_dir) + os.pathsep + os.environ["PATH"],
                        FAKE_ROOT=str(self.root), HUAHUO_TEST_SOURCE_CHECKOUT=str(self.root),
                        HUAHUO_TEST_ACK_CONTEXT="ack-test", HUAHUO_TEST_BUILD_PLATFORM="linux/arm64", HUAHUO_TEST_ACR_REPOSITORY=REPO,
                        HUAHUO_TEST_ACK_STATE_DIR=str(self.root / "state"))

    def invoke(self, script, arg, scenario=""):
        return subprocess.run(["bash", str(SCRIPTS / script), arg], text=True, capture_output=True, timeout=25,
                              env=dict(self.env, SCENARIO=scenario))

    def test_success_and_retry(self):
        for _ in range(2):
            result = self.invoke("release-from-node01.sh", SHA)
            if result.returncode:
                self.fail((result.stderr, [path.read_text() for path in self.root.glob("state/voiceprint/verify.*")]))
            self.assertEqual(json.loads(result.stdout), {"version":1,"sha":SHA,"digest":DIGEST,"status":"deployed"})
        self.assertEqual((self.root / "calls").read_text().splitlines(),
                         ["build"] + ["apply-NetworkPolicy","apply-Service","apply-Deployment"] * 2)

    def test_refuses_wrong_sha_before_build(self):
        result = self.invoke("release-from-node01.sh", SHA, "moved")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {"version":1,"sha":SHA,"status":"failed","stage":"preflight","digest":None})
        self.assertFalse((self.root / "calls").exists())

    def test_inspect_failure_has_no_confirmed_digest(self):
        result = self.invoke("release-from-node01.sh", SHA, "bad_digest")
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout), {"version":1,"sha":SHA,"status":"failed","stage":"build","digest":None})

    def test_build_survives_denied_cluster_or_placement(self):
        for scenario, stage in (("denied","authorization"),("missing","authorization"),("wrong_arch","preflight")):
            result = self.invoke("release-from-node01.sh", SHA, scenario)
            self.assertNotEqual(result.returncode, 0, scenario)
            expected = {"version":1,"sha":SHA,"status":"failed","stage":stage,"digest":DIGEST}
            self.assertEqual(json.loads(result.stdout), expected)
            self.assertTrue(any(json.dumps(expected,separators=(",",":")) in log.read_text()
                                for log in self.root.glob("state/voiceprint/verify.*")))
            self.assertEqual((self.root / "calls").read_text().splitlines(), ["build"])
        self.assertEqual(self.invoke("release-from-node01.sh", SHA).returncode,0)
        self.assertEqual((self.root / "calls").read_text().splitlines().count("build"),1)

    def test_bootstrap_creates_dormant_objects_and_preserves_token(self):
        for _ in range(2):
            result = self.invoke("bootstrap-from-node01.sh", "np-stable")
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "calls").read_text().splitlines(),
                         ["create-token","create-NetworkPolicy","create-Service","create-Deployment","apply-rbac","apply-rbac"])

    def test_startup_probe_requires_a_ready_model_and_401(self):
        template = (SCRIPTS / "k8s.yaml").read_text()
        code = textwrap.dedent(template.split("                - |\n",1)[1].split("            timeoutSeconds:",1)[0])
        ready = {"status":"ready","dimension":192,"modelId":"test"}
        for is_ready, status, expected in ((True,401,0),(True,200,1),(False,401,1),(True,403,1)):
            def answer(request, timeout):
                if isinstance(request,str):
                    return io.BytesIO(json.dumps(ready if is_ready else {"status":"loading"}).encode())
                if status==200: return io.BytesIO(b"{}")
                raise HTTPError(request.full_url,status,"denied",None,io.BytesIO(b'{"code":"unauthorized"}'))
            with self.subTest(is_ready=is_ready,status=status), patch("urllib.request.urlopen",side_effect=answer):
                with self.assertRaises(SystemExit) as outcome: exec(code,{})
                self.assertEqual(outcome.exception.code,expected)


if __name__=="__main__":
    unittest.main()
