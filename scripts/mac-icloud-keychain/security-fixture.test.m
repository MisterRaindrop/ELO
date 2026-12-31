// Compile the production Node-API bridge against an in-memory Security.framework
// test double. These tests never read or mutate the user's Keychain.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <assert.h>
#include <stdlib.h>
#include <string.h>

static NSDictionary *record;

// Model the task as a retained entitlement dictionary supplied by the test process.
static SecTaskRef createTask(CFAllocatorRef allocator) {
    const char *json = getenv("ELO_TEST_ENTITLEMENTS");
    if (!json) return NULL;
    NSData *data = [NSData dataWithBytes:json length:strlen(json)];
    NSDictionary *claims = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
    assert([claims isKindOfClass:[NSDictionary class]]);
    return (SecTaskRef)CFBridgingRetain(claims);
}

static CFTypeRef copyEntitlement(SecTaskRef task, CFStringRef key, CFErrorRef *error) {
    assert(task);
    NSDictionary *claims = (__bridge NSDictionary *)task;
    return CFBridgingRetain(claims[(__bridge NSString *)key]);
}

static NSDictionary *checkQuery(CFDictionaryRef query, bool requiresAccount) {
    NSDictionary *item = (__bridge NSDictionary *)query;
    assert([item[(__bridge id)kSecClass] isEqual:(__bridge id)kSecClassGenericPassword]);
    assert([item[(__bridge id)kSecUseDataProtectionKeychain] isEqual:@YES]);
    assert([item[(__bridge id)kSecAttrSynchronizable] isEqual:@YES]);
    assert([item[(__bridge id)kSecAttrService] isEqual:@"com.misterraindrop.moshihub.uplink-recovery-kit"]);
    if (requiresAccount) assert([item[(__bridge id)kSecAttrAccount] isEqual:@"team"]);
    return item;
}

static OSStatus copyMatching(CFDictionaryRef query, CFTypeRef *result) {
    NSDictionary *item = checkQuery(query, false);
    assert([item[(__bridge id)kSecReturnAttributes] isEqual:@YES]);
    if ([item[(__bridge id)kSecMatchLimit] isEqual:(__bridge id)kSecMatchLimitOne]) {
        assert(!item[(__bridge id)kSecReturnData]);
        const char *mode = getenv("ELO_TEST_KEYCHAIN");
        assert(mode && "Unexpected Keychain query without valid entitlements");
        if (strcmp(mode, "unavailable") == 0) return errSecNotAvailable;
        if (strcmp(mode, "denied") == 0) return errSecMissingEntitlement;
        assert(strcmp(mode, "available") == 0);
        if (!record) return errSecItemNotFound;
        *result = CFBridgingRetain(@{});
    } else {
        assert([item[(__bridge id)kSecMatchLimit] isEqual:(__bridge id)kSecMatchLimitAll]);
        assert([item[(__bridge id)kSecReturnData] isEqual:@YES]);
        if (!record) return errSecItemNotFound;
        *result = CFBridgingRetain(@[record]);
    }
    return errSecSuccess;
}

static OSStatus addItem(CFDictionaryRef attributes, CFTypeRef *result) {
    NSDictionary *item = checkQuery(attributes, true);
    assert([item[(__bridge id)kSecAttrAccessible] isEqual:(__bridge id)kSecAttrAccessibleWhenUnlocked]);
    if (record) return errSecDuplicateItem;
    record = [item copy];
    return errSecSuccess;
}

static OSStatus updateItem(CFDictionaryRef query, CFDictionaryRef attributes) {
    checkQuery(query, true);
    if (!record) return errSecItemNotFound;
    NSDictionary *changes = (__bridge NSDictionary *)attributes;
    assert([changes[(__bridge id)kSecAttrAccessible] isEqual:(__bridge id)kSecAttrAccessibleWhenUnlocked]);
    NSMutableDictionary *updated = [record mutableCopy];
    [updated addEntriesFromDictionary:changes];
    record = updated;
    return errSecSuccess;
}

static OSStatus removeItem(CFDictionaryRef query) {
    checkQuery(query, true);
    if (!record) return errSecItemNotFound;
    record = nil;
    return errSecSuccess;
}

#define SecTaskCreateFromSelf createTask
#define SecTaskCopyValueForEntitlement copyEntitlement
#define SecItemCopyMatching copyMatching
#define SecItemUpdate updateItem
#define SecItemAdd addItem
#define SecItemDelete removeItem
#include "elo_icloud_keychain.m"
