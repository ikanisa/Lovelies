#!/usr/bin/env python3
"""Compile one reviewed Simulator UI runner; never install, launch or reset apps."""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import plistlib
import re
import shutil
import subprocess
import xml.etree.ElementTree as ET


ROOT = pathlib.Path(__file__).resolve().parent.parent
TEMPLATE = ROOT / "scripts/ios-ui-audit"
DEFAULT_SOURCE = ROOT / "ios/Tests/UIAudit/LoveliesFrontendAudit.swift"
SUITES = {
    "baseline": None,
    "bounded-followup": "test08BoundedRecipientAndReadNotificationFollowups",
    "filtered-search": "test09MaximumFilteredSearchPhysicalReachability",
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def compiler_input(data, suite):
    if suite is None:
        return data  # An explicitly supplied historical file is already a complete input.
    bounded_marker = b"    // MARK: - Bounded follow-up\n"
    filtered_marker = b"    // MARK: - Filtered search\n"
    if not data.endswith(b"\n}\n") or data.count(bounded_marker) != 1 or data.count(filtered_marker) != 1:
        raise ValueError("The maintained UI audit needs both named sections in its XCTest class")
    baseline, followups = data[:-2].split(bounded_marker)
    bounded, filtered = followups.split(filtered_marker)
    if suite == "baseline":
        return baseline + b"}\n"
    if suite == "bounded-followup":
        return baseline + bounded + b"}\n"
    return baseline + bounded + filtered + b"}\n"


def write_scheme(destination, selected_test):
    template = TEMPLATE / "LoveliesFrontendAudit.xcscheme"
    if selected_test is None:
        shutil.copy2(template, destination)
        return
    tree = ET.parse(template)
    testables = tree.findall(".//TestableReference")
    if len(testables) != 1:
        raise ValueError("The UI audit scheme must contain one test bundle")
    selected = ET.SubElement(testables[0], "SelectedTests")
    ET.SubElement(selected, "Test", Identifier=f"LoveliesFrontendAudit/{selected_test}()")
    tree.write(destination, encoding="utf-8", xml_declaration=True)


def plan_selection(path):
    with path.open("rb") as stream:
        plan = plistlib.load(stream)
    if "TestConfigurations" in plan:
        targets = [target for config in plan["TestConfigurations"] for target in config["TestTargets"]]
    else:
        targets = [target for target in plan.values() if isinstance(target, dict) and "TestBundlePath" in target]
    if len(targets) != 1 or targets[0].get("BlueprintName") != "LoveliesFrontendAudit":
        raise ValueError("Expected one LoveliesFrontendAudit test bundle in the generated test plan")
    return targets[0].get("OnlyTestIdentifiers", [])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=pathlib.Path, help="New absolute output directory; its parent must exist")
    parser.add_argument("--source", type=pathlib.Path, default=DEFAULT_SOURCE, help="Defaults to the maintained UI audit source")
    parser.add_argument("--suite", choices=SUITES, help="Defaults to baseline for the maintained source")
    parser.add_argument("--source-sha256", required=True, help="SHA256 of the exact Swift input to compile for this suite")
    parser.add_argument("--developer-dir", type=pathlib.Path, default=pathlib.Path("/Applications/Xcode.app/Contents/Developer"))
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    developer = args.developer_dir.resolve(strict=True)
    if not source.is_file() or source.name != "LoveliesFrontendAudit.swift" or not re.fullmatch("[a-f0-9]{64}", args.source_sha256):
        parser.error("Source must match the exact reviewed LoveliesFrontendAudit.swift SHA256")
    suite = args.suite or ("baseline" if source == DEFAULT_SOURCE else None)
    selected_test = SUITES.get(suite)
    original = source.read_bytes()
    try:
        swift = compiler_input(original, suite)
    except ValueError as problem:
        parser.error(str(problem))
    if hashlib.sha256(swift).hexdigest() != args.source_sha256:
        parser.error("Source must match the exact reviewed LoveliesFrontendAudit.swift SHA256 for the selected suite")
    if not args.output.is_absolute() or not args.output.parent.is_dir() or not (developer / "usr/bin/xcodebuild").is_file():
        parser.error("A new absolute output path and an installed Xcode Developer directory are required")
    output = args.output.parent.resolve(strict=True) / args.output.name
    if shutil.disk_usage(ROOT).free <= 2 * 1024**3 or shutil.disk_usage(output.parent).free <= 4 * 1024**3:
        parser.error("Insufficient build reserve:2GiB source volume/4GiB output volume required")
    # Exclusive creation never adopts or overwrites another run or user folder.
    output.mkdir(mode=0o700)
    inputs = [pathlib.Path(__file__).resolve(), TEMPLATE / "project.pbxproj.template", TEMPLATE / "LoveliesFrontendAudit.xcscheme", source]
    frozen = {str(path): hashlib.sha256(original).hexdigest() if path == source else digest(path) for path in inputs}
    result = {"status": "running", "started_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
              "source": frozen, "source_inputs": len(frozen), "source_sha256": args.source_sha256,
              "suite": suite or "explicit-source", "selected_test": selected_test,
              "scope": "Simulator UI test runner compilation."}
    try:
        archived = output / "source/LoveliesFrontendAudit.swift"
        archived.parent.mkdir(mode=0o700)
        archived.write_bytes(swift)
        assert digest(archived) == args.source_sha256
        project = output / "LoveliesFrontendAudit.xcodeproj"
        scheme = project / "xcshareddata/xcschemes/LoveliesFrontendAudit.xcscheme"
        scheme.parent.mkdir(parents=True)
        template = (TEMPLATE / "project.pbxproj.template").read_text()
        assert template.count("__LOVELIES_QA_SOURCE__") == 1
        (project / "project.pbxproj").write_text(template.replace("__LOVELIES_QA_SOURCE__", json.dumps(str(archived), ensure_ascii=False)))
        write_scheme(scheme, selected_test)
        derived = output / "DerivedData"
        command = [str(developer / "usr/bin/xcodebuild"), "-project", str(project), "-scheme", "LoveliesFrontendAudit",
                   "-configuration", "Debug", "-sdk", "iphonesimulator", "-destination", "generic/platform=iOS Simulator",
                   "-derivedDataPath", str(derived), "-jobs", "2", "ARCHS=arm64", "ONLY_ACTIVE_ARCH=YES",
                   "CODE_SIGNING_ALLOWED=NO", "COMPILER_INDEX_STORE_ENABLE=NO", "build-for-testing"]
        result["command"] = command
        result["developer_dir"] = str(developer)
        (output / "source-seal.json").write_text(json.dumps(result, indent=2) + "\n")
        with (output / "build.stdout").open("xb") as stdout, (output / "build.stderr").open("xb") as stderr:
            process = subprocess.run(command, cwd=ROOT, env=dict(os.environ, DEVELOPER_DIR=str(developer)), stdout=stdout, stderr=stderr, timeout=600)
        result["exit_code"] = process.returncode
        assert process.returncode == 0, "Runner build failed; original output retained"
        lists = list((derived / "Build/Intermediates.noindex").rglob("LoveliesFrontendAudit.SwiftFileList"))
        assert len(lists) == 1
        compiled = [line.strip().strip('"') for line in lists[0].read_text().splitlines() if line.strip()]
        assert compiled == [str(archived)], "Expected exactly the archived reviewed Swift source"
        products = derived / "Build/Products"
        runs = list(products.glob("*.xctestrun"))
        assert len(runs) == 1
        selected = plan_selection(runs[0])
        if selected != ([f"LoveliesFrontendAudit/{selected_test}()"] if selected_test else []):
            raise ValueError("Generated XCTest plan differs from the requested UI audit suite")
        result.update(status="passed_one_file_simulator_runner_compile", actual_compiler_file_list=compiled,
                      archived_source=str(archived), xctestrun=str(runs[0]), only_test_identifiers=selected,
                      products={str(path.relative_to(products)): digest(path) for path in sorted(products.rglob("*")) if path.is_file() and not path.is_symlink()})
    except Exception as problem:
        result.update(status="failed_or_unknown", error_type=type(problem).__name__, error=str(problem))
    finally:
        result["source_unchanged"] = all(path.is_file() and digest(path) == frozen[str(path)] for path in inputs)
        if not result["source_unchanged"]:
            result["status"] = "failed_or_unknown"
        result["finished_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        (output / "result.json").write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps({key: value for key, value in result.items() if key not in ["source", "products", "command"]}))
    return 0 if result["status"] == "passed_one_file_simulator_runner_compile" else 1


if __name__ == "__main__":
    raise SystemExit(main())
