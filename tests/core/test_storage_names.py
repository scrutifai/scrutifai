"""The name a computer's file is saved under when storage does not take its own (core/storage/base.py
clean_key_part, clean_rel_path, free_name): a sign Windows cannot keep becomes "_", so the file is saved all the
same, and the refusals that are about safety stay refusals."""

import pytest

from core.storage.base import clean_key_part, clean_rel_path, free_name, key_part_ok, rel_path_ok


@pytest.mark.parametrize("name, saved", [
    ("Screenshot from 2026-12-31 10:22:33.png", "Screenshot from 2026-12-31 10_22_33.png"),
    ("report-10:30.csv", "report-10_30.csv"), ("a<b", "a_b"), ("a>b", "a_b"), ('a"b', "a_b"), ("a|b", "a_b"),
    ("a?b", "a_b"), ("a*b", "a_b"), (":::", "___"), ("a.", "a"), ("a ", "a"), ("a. .", "a"), ("...", "_"), (" ", "_"),
    ("CON", "_CON"), ("aux.txt", "_aux.txt"), ("nul", "_nul"), ("COM1.log", "_COM1.log"), ("lpt9", "_lpt9"),
    ("con:.txt", "con_.txt"),
])
def test_a_name_storage_does_not_take_is_cleaned_not_refused(name, saved):
    assert not key_part_ok(name)
    assert clean_key_part(name) == saved
    assert key_part_ok(saved)


@pytest.mark.parametrize("name", ["report.pdf", "تقرير نهائي.txt", "a b (2).tar.gz", ".hidden", "final-data.bin"])
def test_a_name_storage_takes_stays_as_it_is(name):
    assert clean_key_part(name) == name
    assert clean_rel_path(f"team/{name}") == f"team/{name}"


@pytest.mark.parametrize("name", ["", ".", "..", "a\\b", "a\x00b", "a\x01b", "a\nb", "a\ud800b"])
def test_the_refusals_that_are_about_safety_stay_refusals(name):
    assert not key_part_ok(name)
    assert clean_key_part(name) is None
    assert clean_rel_path(f"ok/{name}") is None


@pytest.mark.parametrize("path", ["", "/etc/passwd", "../evil.txt", "sub/../../x", "a//b", "a/", "/a:b", None, 5])
def test_a_path_that_is_not_a_plain_relative_path_has_no_saved_name(path):
    assert clean_rel_path(path) is None


def test_every_folder_of_a_path_is_cleaned():
    assert clean_rel_path("shots 10:22/a?b/c*.txt") == "shots 10_22/a_b/c_.txt"
    assert rel_path_ok(clean_rel_path("team/final/x:y.png"))


def test_a_name_that_is_taken_gets_a_number_before_its_ending():
    taken = {"a_b.txt", "team/a_b"}
    assert free_name("new.txt", taken) == "new.txt" and "new.txt" in taken
    assert free_name("a_b.txt", taken) == "a_b (2).txt"
    assert free_name("a_b.txt", taken) == "a_b (3).txt"
    assert free_name("team/a_b", taken) == "team/a_b (2)"
    assert free_name("d/.env", {"d/.env"}) == "d/.env (2)"
    assert all(rel_path_ok(p) for p in taken)
