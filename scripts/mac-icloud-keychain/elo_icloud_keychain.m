// Loaded into Electron Main. Only the enclosing app can claim the access group.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#define NAPI_VERSION 8
#include <node_api.h>

static NSMutableDictionary *query(NSString *account) {
    NSMutableDictionary *item = [@{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecUseDataProtectionKeychain: @YES,
        (__bridge id)kSecAttrSynchronizable: @YES,
        (__bridge id)kSecAttrService: @"com.misterraindrop.moshihub.uplink-recovery-kit"
    } mutableCopy];
    if (account) item[(__bridge id)kSecAttrAccount] = account;
    return item;
}

static napi_value failure(napi_env env, OSStatus status) {
    // Never include an account, label, or item data in an exception.
    napi_throw_error(env, NULL, [NSString stringWithFormat:@"Apple Keychain error (%d)", (int)status].UTF8String);
    return NULL;
}

static napi_value boolean(napi_env env, bool value) {
    napi_value result;
    return napi_get_boolean(env, value, &result) == napi_ok ? result : NULL;
}

static napi_value string(napi_env env, NSString *value) {
    napi_value result;
    return napi_create_string_utf8(env, value.UTF8String, [value lengthOfBytesUsingEncoding:NSUTF8StringEncoding],
                                   &result) == napi_ok ? result : NULL;
}

static NSString *argument(napi_env env, napi_value value) {
    size_t length = 0;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &length) != napi_ok || !length || length > 8192) return nil;
    NSMutableData *bytes = [NSMutableData dataWithLength:length + 1];
    if (napi_get_value_string_utf8(env, value, bytes.mutableBytes, bytes.length, NULL) != napi_ok) return nil;
    NSString *result = [[NSString alloc] initWithBytes:bytes.bytes length:length encoding:NSUTF8StringEncoding];
    [bytes resetBytesInRange:NSMakeRange(0, bytes.length)];
    return result;
}

static bool hasKeychainEntitlements(void) {
    SecTaskRef task = SecTaskCreateFromSelf(NULL);
    if (!task) return false;
    id appID = CFBridgingRelease(SecTaskCopyValueForEntitlement(task, CFSTR("com.apple.application-identifier"), NULL));
    id groups = CFBridgingRelease(SecTaskCopyValueForEntitlement(task, CFSTR("keychain-access-groups"), NULL));
    CFRelease(task);

    if (![appID isKindOfClass:[NSString class]] || ![appID length] || ![groups isKindOfClass:[NSArray class]])
        return false;
    for (id group in groups) {
        if ([group isKindOfClass:[NSString class]] && [group length] > 0) return true;
    }
    return false;
}

static OSStatus probeStatus(void) {
    // An unentitled process can get errSecItemNotFound on reads even when writes would fail.
    if (!hasKeychainEntitlements()) return errSecMissingEntitlement;
    NSMutableDictionary *item = query(nil);
    item[(__bridge id)kSecReturnAttributes] = @YES;
    item[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitOne;
    CFTypeRef result = NULL;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)item, &result);
    if (result) CFRelease(result);
    return status;
}

static napi_value probe(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        OSStatus status = probeStatus();
        bool available = status == errSecSuccess || status == errSecItemNotFound;
        napi_value response, code;
        napi_create_object(env, &response);
        napi_set_named_property(env, response, "available", boolean(env, available));
        if (!available) {
            napi_create_int32(env, status, &code);
            napi_set_named_property(env, response, "status", code);
            napi_set_named_property(env, response, "reason",
                string(env, status == errSecMissingEntitlement ? @"missing-entitlement" : @"keychain-error"));
        }
        return response;
    }
}

static napi_value saveItem(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        size_t count = 3;
        napi_value args[3];
        if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3)
            return failure(env, errSecParam);
        NSString *account = argument(env, args[0]), *label = argument(env, args[1]), *value = argument(env, args[2]);
        if (!account || !label || !value) return failure(env, errSecParam);
        NSMutableDictionary *item = query(account);
        NSDictionary *attributes = @{
            (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleWhenUnlocked,
            (__bridge id)kSecAttrLabel: label,
            (__bridge id)kSecValueData: [value dataUsingEncoding:NSUTF8StringEncoding]
        };
        OSStatus status = SecItemUpdate((__bridge CFDictionaryRef)item, (__bridge CFDictionaryRef)attributes);
        if (status == errSecItemNotFound) {
            [item addEntriesFromDictionary:attributes];
            status = SecItemAdd((__bridge CFDictionaryRef)item, NULL);
        }
        if (status != errSecSuccess) return failure(env, status);
        napi_value result;
        napi_get_undefined(env, &result);
        return result;
    }
}

static napi_value listItems(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        NSMutableDictionary *item = query(nil);
        item[(__bridge id)kSecReturnAttributes] = @YES;
        item[(__bridge id)kSecReturnData] = @YES;
        item[(__bridge id)kSecMatchLimit] = (__bridge id)kSecMatchLimitAll;
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)item, &result);
        NSArray *items = CFBridgingRelease(result);
        if (status != errSecSuccess && status != errSecItemNotFound) return failure(env, status);
        napi_value array;
        napi_create_array(env, &array);
        uint32_t index = 0;
        for (NSDictionary *entry in items) {
            NSString *account = entry[(__bridge id)kSecAttrAccount];
            NSString *label = entry[(__bridge id)kSecAttrLabel] ?: @"";
            NSData *data = entry[(__bridge id)kSecValueData];
            if (!account || !data) continue;
            NSString *value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
            if (!value) continue;
            napi_value row;
            napi_create_object(env, &row);
            napi_set_named_property(env, row, "account", string(env, account));
            napi_set_named_property(env, row, "label", string(env, label));
            napi_set_named_property(env, row, "valueUtf8", string(env, value));
            napi_set_element(env, array, index++, row);
        }
        return array;
    }
}

static napi_value deleteItem(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        napi_value arg;
        size_t count = 1;
        if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok || count != 1)
            return failure(env, errSecParam);
        NSString *account = argument(env, arg);
        if (!account) return failure(env, errSecParam);
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query(account));
        if (status != errSecSuccess && status != errSecItemNotFound) return failure(env, status);
        return boolean(env, status == errSecSuccess);
    }
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor methods[] = {
        {.utf8name = "probe", .method = probe},
        {.utf8name = "saveItem", .method = saveItem},
        {.utf8name = "listItems", .method = listItems},
        {.utf8name = "deleteItem", .method = deleteItem},
    };
    if (napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods) != napi_ok) return NULL;
    return exports;
}
