/* The notes app's ids. */

#include "../src/notes.h"
#include "test.h"

static void test_id_valid(void)
{
    CHECK(notes_id_valid("0123456789abcdef0123456789abcdef"));
    CHECK(notes_id_valid("ffffffffffffffffffffffffffffffff"));
    CHECK(!notes_id_valid(""));
    CHECK(!notes_id_valid("0123456789abcdef0123456789abcde"));   /* 31 */
    CHECK(!notes_id_valid("0123456789abcdef0123456789abcdef0")); /* 33 */
    CHECK(!notes_id_valid("0123456789ABCDEF0123456789abcdef"));  /* upper case */
    CHECK(!notes_id_valid("0123456789abcdeg0123456789abcdef"));  /* not hex */
    CHECK(!notes_id_valid("0123456789abcdef-123456789abcdef"));
    CHECK(!notes_id_valid("0123456789abcdef 123456789abcdef"));
}

static void test_new_id(void)
{
    char a[NOTES_ID_LEN + 1], b[NOTES_ID_LEN + 1];
    CHECK(notes_new_id(a) == 0 && notes_id_valid(a));
    CHECK(notes_new_id(b) == 0 && notes_id_valid(b));
    CHECK(strcmp(a, b) != 0);
}

int main(void)
{
    test_id_valid();
    test_new_id();
    TEST_DONE();
}
