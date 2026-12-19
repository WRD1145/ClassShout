#!/usr/bin/env python3
"""不安装进系统，解开全部 Linux 格式并启动真实程序；验证更新包应用后的启动。"""
import argparse
import hashlib
import json
import os
import platform
from pathlib import Path, PurePosixPath
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile


def probe(executable, state, extra_env=None):
    state.mkdir(parents=True, exist_ok=True)
    environment = os.environ.copy()
    environment.update(CLASSSHOUT_DATA_DIR=str(state / "data"), APPIMAGE_EXTRACT_AND_RUN="1")
    if extra_env:
        environment.update(extra_env)
    log_path = state / "startup.log"
    with log_path.open("w") as log:
        process = subprocess.Popen([str(executable)], env=environment, stdout=log, stderr=log, start_new_session=True)
        try:
            end = time.monotonic() + 8
            while process.poll() is None and time.monotonic() < end:
                time.sleep(0.1)
            if process.poll() is not None:
                raise RuntimeError(f"启动失败：{executable}\n{log_path.read_text()}")
            print(f"[通过] 真实启动并持续运行：{executable.name}", flush=True)
        finally:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()


def extract_rpm(archive, destination):
    # newc 归档由 rpm2cpio 解码；只接受本次构建的常规文件和目录。
    data = subprocess.check_output(["rpm2cpio", str(archive)])
    position = 0
    while position + 110 <= len(data):
        header = data[position:position + 110]
        if header[:6] not in (b"070701", b"070702"):
            raise ValueError("RPM CPIO 格式异常。")
        size = int(header[54:62], 16)
        namesize = int(header[94:102], 16)
        mode = int(header[14:22], 16)
        position += 110
        name = data[position:position + namesize - 1].decode()
        position = (position + namesize + 3) & ~3
        if name == "TRAILER!!!":
            return
        relative = Path(name.removeprefix("./"))
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("RPM 路径越界。")
        path = destination / relative
        if stat.S_ISDIR(mode):
            path.mkdir(parents=True, exist_ok=True)
        elif stat.S_ISREG(mode):
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data[position:position + size])
            # 只保留"可执行 / 不可执行"的常规权限，不照抄归档里的组/其他写位。
            path.chmod(0o755 if mode & stat.S_IXUSR else 0o644)
        elif stat.S_ISLNK(mode) and relative.parts[:3] == ("usr", "lib", ".build-id"):
            # rpmbuild 可能生成 /usr/lib/.build-id 的 ELF 校验链接；它们对运行程序没有作用，
            # 测试沙盒里不创建，也不会影响后续文件校验。
            pass
        else:
            raise ValueError("RPM 存在未预期的特殊文件。")
        position = (position + size + 3) & ~3
    raise ValueError("RPM 缺少归档结束标记。")


def safe_target(root, name):
    """把归档成员名限制在解压目录内；绝对路径、`..` 与目录外结果都拒绝。"""
    relative = PurePosixPath(name.replace("\\", "/"))
    if relative.is_absolute() or ".." in relative.parts:
        raise ValueError("归档成员路径越界。")
    target = (root / Path(*relative.parts)).resolve()
    if target != root and root not in target.parents:
        raise ValueError("归档成员路径越界。")
    return target


def extract_tar_safely(archive, destination):
    """只解出常规文件与目录，不跟随链接、不照抄危险权限位。"""
    destination.mkdir(parents=True, exist_ok=True)
    root = destination.resolve()
    for member in archive.getmembers():
        target = safe_target(root, member.name)
        if member.isdir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        if member.issym() or member.islnk() or not member.isfile():
            raise ValueError("tar 存在未预期的特殊文件或链接。")
        target.parent.mkdir(parents=True, exist_ok=True)
        source = archive.extractfile(member)
        if source is None:
            raise ValueError("tar 成员无法读取。")
        with source, target.open("wb") as output:
            shutil.copyfileobj(source, output)
        target.chmod(0o755 if member.mode & stat.S_IXUSR else 0o644)


def extract_zip_safely(archive, destination):
    """更新包只应包含常规文件；逐项校验路径后再写入磁盘。"""
    destination.mkdir(parents=True, exist_ok=True)
    root = destination.resolve()
    for info in archive.infolist():
        target = safe_target(root, info.filename)
        if info.is_dir():
            target.mkdir(parents=True, exist_ok=True)
            continue
        if stat.S_ISLNK(info.external_attr >> 16):
            raise ValueError("更新包包含符号链接。")
        target.parent.mkdir(parents=True, exist_ok=True)
        with archive.open(info) as source, target.open("wb") as output:
            shutil.copyfileobj(source, output)


APPS = {
    "classroom": {
        "product": "ClassShout.Classroom",
        "assembly": "ClassShout.Classroom",
        "preserved": "bells.json",
    },
    "teacher": {
        "product": "ClassShout.Teacher",
        "assembly": "ClassShout.Teacher.Desktop",
        "preserved": "teacher.json",
    },
    "server": {
        "product": "ClassShout.RelayServer",
        "assembly": "ClassShout.RelayServer",
        "preserved": "relay-config.json",
    },
}


def main(directory, architecture, app):
    directory = directory.resolve()
    info = APPS[app]
    product = f"{info['product']}-linux-{architecture}"
    assembly = info["assembly"]
    package = f"classshout-{app}"
    preserved = info["preserved"]
    runtime_env = {"ASPNETCORE_URLS": "http://127.0.0.1:0"} if app == "server" else None
    with tempfile.TemporaryDirectory(prefix="cs-linux-package-test-") as folder:
        root = Path(folder)
        tar = root / "tar"
        with tarfile.open(directory / f"{product}.tar.gz") as archive:
            extract_tar_safely(archive, tar)
        tar_root = tar / info["product"]
        if app == "server":
            (tar_root / preserved).write_text(json.dumps(
                {"AdminUsername": "admin", "AdminPassword": "test-only-password", "TelemetryEnabled": False}))
        probe(tar_root / assembly, root / "tar-state", runtime_env)
        if app != "server":
            for kind in ("deb", "rpm"):
                destination = root / kind
                destination.mkdir()
                if kind == "deb":
                    subprocess.run(["dpkg-deb", "-x", str(directory / f"{product}.deb"), str(destination)], check=True)
                else:
                    extract_rpm(directory / f"{product}.rpm", destination)
                install = destination / "opt" / package
                assert (install / "classshout-package-manager").read_text().strip() == kind
                assert (destination / f"usr/share/applications/{package}.desktop").is_file()
                assert (destination / f"usr/bin/{package}").stat().st_mode & stat.S_IXUSR
                probe(install / assembly, root / f"{kind}-state")
            probe(directory / f"{product}.AppImage", root / "appimage-state")
        payload = root / "payload"
        with zipfile.ZipFile(directory / f"{product}-update.zip") as archive:
            extract_zip_safely(archive, payload)
        manifest = json.loads((payload / "classshout-update.json").read_text())
        assert manifest["appId"] == app
        for file in manifest["files"]:
            path = payload / file["path"]
            assert hashlib.sha256(path.read_bytes()).hexdigest() == file["sha256"]
            if file["executable"]:
                path.chmod(0o755)
        target = root / "old-install"
        target.mkdir()
        (target / assembly).write_text("旧入口占位")
        preserved_content = (
            json.dumps({"AdminUsername": "admin", "AdminPassword": "test-only-password", "TelemetryEnabled": False})
            if app == "server" else "保留本机配置")
        (target / preserved).write_text(preserved_content)
        result = root / "update-result.txt"
        request = root / "request.json"
        request.write_text(json.dumps(dict(payload=str(payload), target=str(target), appId=app, version=manifest["version"],
            parentId=0, parentStartTicks=0, resultPath=str(result), restart=True)))
        environment = os.environ.copy()
        environment["CLASSSHOUT_DATA_DIR"] = str(root / "updated-state")
        if runtime_env:
            environment.update(runtime_env)
        restarted = []
        try:
            subprocess.run([str(payload / assembly), "--apply-update", str(request)], env=environment, check=True, timeout=90)
            assert "更新成功" in result.read_text()
            assert (target / preserved).read_text() == preserved_content
            for item in Path("/proc").iterdir():
                if not item.name.isdigit():
                    continue
                try:
                    if (item / "exe").resolve() == target / assembly:
                        restarted.append(int(item.name))
                except (OSError, RuntimeError):
                    pass
            assert restarted, "更新器没有真正启动新程序。"
            time.sleep(8)
            assert all(Path(f"/proc/{pid}/exe").resolve() == target / assembly for pid in restarted)
            print("[通过] 更新器自动重启了新程序，运行 8 秒未退出。", flush=True)
        finally:
            for pid in restarted:
                try:
                    os.kill(pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        print(f"[通过] 更新包实际覆盖、保留配置并启动；{info['product']} Linux 产物验收通过。", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--architecture", choices=["x64", "arm64"], default="arm64" if platform.machine().lower() in ("aarch64", "arm64") else "x64")
    parser.add_argument("--app", choices=["classroom", "teacher", "server"], default="classroom")
    options = parser.parse_args()
    main(options.directory, options.architecture, options.app)
