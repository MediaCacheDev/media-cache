#include <gtest/gtest.h>
#include <mediacache/eviction_policy.h>
#include <string>
#include <cstdint>

using namespace mediacache;

// ─── Config helper tests ─────────────────────────────────────

class ConfigHelpersTest : public ::testing::Test {
protected:
    EvictionPolicyConfig cfg_;

    void SetUp() override {
        cfg_["dbl"] = 3.14;
        cfg_["int"] = int64_t{42};
        cfg_["str"] = std::string("hello");
        cfg_["flag"] = true;
        cfg_["flag_off"] = false;
        cfg_["zero"] = int64_t{0};
        cfg_["one"] = int64_t{1};
    }
};

TEST_F(ConfigHelpersTest, ConfigDoubleReturnsDouble) {
    EXPECT_DOUBLE_EQ(configDouble(cfg_, "dbl"), 3.14);
}

TEST_F(ConfigHelpersTest, ConfigDoubleConvertsInt) {
    EXPECT_DOUBLE_EQ(configDouble(cfg_, "int"), 42.0);
}

TEST_F(ConfigHelpersTest, ConfigDoubleReturnDefaultForMissing) {
    EXPECT_DOUBLE_EQ(configDouble(cfg_, "missing", 9.9), 9.9);
}

TEST_F(ConfigHelpersTest, ConfigDoubleReturnDefaultForWrongType) {
    EXPECT_DOUBLE_EQ(configDouble(cfg_, "str", 1.0), 1.0);
}

TEST_F(ConfigHelpersTest, ConfigDoubleDefaultIsZero) {
    EXPECT_DOUBLE_EQ(configDouble(cfg_, "missing"), 0.0);
}

TEST_F(ConfigHelpersTest, ConfigIntReturnsInt) {
    EXPECT_EQ(configInt(cfg_, "int"), 42);
}

TEST_F(ConfigHelpersTest, ConfigIntConvertsDouble) {
    EXPECT_EQ(configInt(cfg_, "dbl"), 3);
}

TEST_F(ConfigHelpersTest, ConfigIntReturnDefaultForMissing) {
    EXPECT_EQ(configInt(cfg_, "missing", 99), 99);
}

TEST_F(ConfigHelpersTest, ConfigIntReturnDefaultForWrongType) {
    EXPECT_EQ(configInt(cfg_, "str", 77), 77);
}

TEST_F(ConfigHelpersTest, ConfigIntDefaultIsZero) {
    EXPECT_EQ(configInt(cfg_, "missing"), 0);
}

TEST_F(ConfigHelpersTest, ConfigStringReturnsString) {
    EXPECT_EQ(configString(cfg_, "str"), "hello");
}

TEST_F(ConfigHelpersTest, ConfigStringReturnDefaultForMissing) {
    EXPECT_EQ(configString(cfg_, "missing", "fallback"), "fallback");
}

TEST_F(ConfigHelpersTest, ConfigStringReturnDefaultForWrongType) {
    EXPECT_EQ(configString(cfg_, "dbl", "nope"), "nope");
}

TEST_F(ConfigHelpersTest, ConfigStringDefaultIsEmpty) {
    EXPECT_EQ(configString(cfg_, "missing"), "");
}

TEST_F(ConfigHelpersTest, ConfigBoolReturnsBool) {
    EXPECT_TRUE(configBool(cfg_, "flag"));
    EXPECT_FALSE(configBool(cfg_, "flag_off"));
}

TEST_F(ConfigHelpersTest, ConfigBoolConvertsIntToTrue) {
    EXPECT_TRUE(configBool(cfg_, "one"));
}

TEST_F(ConfigHelpersTest, ConfigBoolConvertsIntZeroToFalse) {
    EXPECT_FALSE(configBool(cfg_, "zero"));
}

TEST_F(ConfigHelpersTest, ConfigBoolReturnDefaultForMissing) {
    EXPECT_TRUE(configBool(cfg_, "missing", true));
    EXPECT_FALSE(configBool(cfg_, "missing", false));
}

TEST_F(ConfigHelpersTest, ConfigBoolReturnDefaultForWrongType) {
    EXPECT_FALSE(configBool(cfg_, "str"));
    EXPECT_FALSE(configBool(cfg_, "dbl"));
}

TEST_F(ConfigHelpersTest, ConfigBoolDefaultIsFalse) {
    EXPECT_FALSE(configBool(cfg_, "missing"));
}

TEST_F(ConfigHelpersTest, EmptyConfigReturnsDefaults) {
    EvictionPolicyConfig empty;
    EXPECT_DOUBLE_EQ(configDouble(empty, "x", 1.5), 1.5);
    EXPECT_EQ(configInt(empty, "x", 10), 10);
    EXPECT_EQ(configString(empty, "x", "def"), "def");
    EXPECT_FALSE(configBool(empty, "x"));
}

// ─── ConfigValue variant tests ───────────────────────────────

TEST(ConfigValueTest, HoldsAllTypes) {
    ConfigValue v1 = int64_t{100};
    EXPECT_NE(std::get_if<int64_t>(&v1), nullptr);
    EXPECT_EQ(std::get<int64_t>(v1), 100);

    ConfigValue v2 = 2.5;
    EXPECT_NE(std::get_if<double>(&v2), nullptr);
    EXPECT_DOUBLE_EQ(std::get<double>(v2), 2.5);

    ConfigValue v3 = std::string("test");
    EXPECT_NE(std::get_if<std::string>(&v3), nullptr);
    EXPECT_EQ(std::get<std::string>(v3), "test");

    ConfigValue v4 = true;
    EXPECT_NE(std::get_if<bool>(&v4), nullptr);
    EXPECT_TRUE(std::get<bool>(v4));

    ConfigValue v5 = false;
    EXPECT_FALSE(std::get<bool>(v5));
}

TEST(ConfigValueTest, CanBeStoredInMap) {
    EvictionPolicyConfig cfg;
    cfg["a"] = int64_t{1};
    cfg["b"] = 2.0;
    cfg["c"] = std::string("three");
    cfg["d"] = true;

    EXPECT_EQ(cfg.size(), 4u);
    EXPECT_EQ(std::get<int64_t>(cfg["a"]), 1);
    EXPECT_DOUBLE_EQ(std::get<double>(cfg["b"]), 2.0);
    EXPECT_EQ(std::get<std::string>(cfg["c"]), "three");
    EXPECT_TRUE(std::get<bool>(cfg["d"]));
}

TEST(ConfigValueTest, CanOverwriteWithDifferentType) {
    EvictionPolicyConfig cfg;
    cfg["x"] = int64_t{42};
    EXPECT_EQ(std::get<int64_t>(cfg["x"]), 42);

    cfg["x"] = std::string("now a string");
    EXPECT_EQ(std::get<std::string>(cfg["x"]), "now a string");
}

// ─── Factory registry tests ──────────────────────────────────

namespace {

class TestPolicy : public IEvictionPolicy {
public:
    double threshold;
    std::string mode;
    bool verbose;

    TestPolicy(double t, const std::string& m, bool v)
        : threshold(t), mode(m), verbose(v) {}

    std::string type() const override { return "test_policy"; }
    void onAccess(CacheEntry&, int64_t) override {}
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>&, int) override {
        return {};
    }
};

std::shared_ptr<IEvictionPolicy> createTestPolicy(const EvictionPolicyConfig& cfg) {
    return std::make_shared<TestPolicy>(
        configDouble(cfg, "threshold", 0.5),
        configString(cfg, "mode", "default"),
        configBool(cfg, "verbose", false)
    );
}

class MinimalPolicy : public IEvictionPolicy {
public:
    std::string type() const override { return "minimal"; }
    void onAccess(CacheEntry&, int64_t) override {}
    std::vector<std::string> getEvictionCandidates(
        const std::unordered_map<std::string, CacheEntry>&, int) override {
        return {};
    }
};

std::shared_ptr<IEvictionPolicy> createMinimalPolicy(const EvictionPolicyConfig&) {
    return std::make_shared<MinimalPolicy>();
}

}  // namespace

class FactoryRegistryTest : public ::testing::Test {
protected:
    void SetUp() override {
        registerEvictionPolicyFactory("test_policy", createTestPolicy);
        registerEvictionPolicyFactory("minimal", createMinimalPolicy);
    }
};

TEST_F(FactoryRegistryTest, HasEvictionPolicyFactory) {
    EXPECT_TRUE(hasEvictionPolicyFactory("test_policy"));
    EXPECT_TRUE(hasEvictionPolicyFactory("minimal"));
    EXPECT_FALSE(hasEvictionPolicyFactory("nonexistent"));
    EXPECT_FALSE(hasEvictionPolicyFactory(""));
}

TEST_F(FactoryRegistryTest, CreateFromFactoryNoConfig) {
    auto policy = createEvictionPolicyFromFactory("minimal");
    ASSERT_NE(policy, nullptr);
    EXPECT_EQ(policy->type(), "minimal");
}

TEST_F(FactoryRegistryTest, CreateFromFactoryWithConfig) {
    EvictionPolicyConfig cfg;
    cfg["threshold"] = 0.75;
    cfg["mode"] = std::string("strict");
    cfg["verbose"] = true;

    auto policy = createEvictionPolicyFromFactory("test_policy", cfg);
    ASSERT_NE(policy, nullptr);
    EXPECT_EQ(policy->type(), "test_policy");

    auto* tp = dynamic_cast<TestPolicy*>(policy.get());
    ASSERT_NE(tp, nullptr);
    EXPECT_DOUBLE_EQ(tp->threshold, 0.75);
    EXPECT_EQ(tp->mode, "strict");
    EXPECT_TRUE(tp->verbose);
}

TEST_F(FactoryRegistryTest, CreateFromFactoryUsesDefaults) {
    auto policy = createEvictionPolicyFromFactory("test_policy");
    ASSERT_NE(policy, nullptr);

    auto* tp = dynamic_cast<TestPolicy*>(policy.get());
    ASSERT_NE(tp, nullptr);
    EXPECT_DOUBLE_EQ(tp->threshold, 0.5);
    EXPECT_EQ(tp->mode, "default");
    EXPECT_FALSE(tp->verbose);
}

TEST_F(FactoryRegistryTest, CreateFromFactoryWithMixedConfig) {
    EvictionPolicyConfig cfg;
    cfg["threshold"] = int64_t{10};
    cfg["mode"] = std::string("relaxed");
    cfg["verbose"] = false;

    auto policy = createEvictionPolicyFromFactory("test_policy", cfg);
    ASSERT_NE(policy, nullptr);

    auto* tp = dynamic_cast<TestPolicy*>(policy.get());
    ASSERT_NE(tp, nullptr);
    EXPECT_DOUBLE_EQ(tp->threshold, 10.0);  // int64_t → double via configDouble
    EXPECT_EQ(tp->mode, "relaxed");
    EXPECT_FALSE(tp->verbose);
}

TEST_F(FactoryRegistryTest, UnknownFactoryReturnsNull) {
    auto policy = createEvictionPolicyFromFactory("unknown");
    EXPECT_EQ(policy, nullptr);
}

TEST_F(FactoryRegistryTest, EmptyNameReturnsNull) {
    auto policy = createEvictionPolicyFromFactory("");
    EXPECT_EQ(policy, nullptr);
}

TEST_F(FactoryRegistryTest, RegisterOverwritesPrevious) {
    registerEvictionPolicyFactory("test_policy", createMinimalPolicy);
    auto policy = createEvictionPolicyFromFactory("test_policy");
    ASSERT_NE(policy, nullptr);
    EXPECT_EQ(policy->type(), "minimal");

    registerEvictionPolicyFactory("test_policy", createTestPolicy);
}

TEST_F(FactoryRegistryTest, RegisterIgnoresNullFactory) {
    registerEvictionPolicyFactory("null_factory", nullptr);
    EXPECT_FALSE(hasEvictionPolicyFactory("null_factory"));
}

TEST_F(FactoryRegistryTest, RegisterIgnoresEmptyName) {
    registerEvictionPolicyFactory("", createMinimalPolicy);
    EXPECT_FALSE(hasEvictionPolicyFactory(""));
}

TEST_F(FactoryRegistryTest, MultipleFactoriesCoexist) {
    auto p1 = createEvictionPolicyFromFactory("test_policy");
    auto p2 = createEvictionPolicyFromFactory("minimal");
    ASSERT_NE(p1, nullptr);
    ASSERT_NE(p2, nullptr);
    EXPECT_EQ(p1->type(), "test_policy");
    EXPECT_EQ(p2->type(), "minimal");
}
