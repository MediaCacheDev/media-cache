#include <gtest/gtest.h>
#include <mediacache/handle_registry.h>

#include <atomic>
#include <chrono>
#include <thread>
#include <vector>

using mediacache::HandleRegistry;

namespace {

struct Tracked {
    explicit Tracked(std::atomic<int>& destroyed, int tag = 0) : destroyed_(destroyed), tag(tag) {}
    ~Tracked() { destroyed_.fetch_add(1); }
    std::atomic<int>& destroyed_;
    int tag;
    std::atomic<int> uses{0};
};

}  // namespace

TEST(HandleRegistryTest, HandlesStartAtOneAndAreNeverReused) {
    std::atomic<int> destroyed{0};
    HandleRegistry<Tracked> registry;
    const int64_t a = registry.add(std::make_shared<Tracked>(destroyed));
    const int64_t b = registry.add(std::make_shared<Tracked>(destroyed));
    EXPECT_EQ(a, 1);
    EXPECT_EQ(b, 2);
    registry.release(a);
    EXPECT_EQ(registry.add(std::make_shared<Tracked>(destroyed)), 3);
    EXPECT_EQ(registry.add(nullptr), 0);
    EXPECT_EQ(registry.size(), 2u);
}

TEST(HandleRegistryTest, ReleasedAndUnknownHandlesResolveToNull) {
    std::atomic<int> destroyed{0};
    HandleRegistry<Tracked> registry;
    const int64_t h = registry.add(std::make_shared<Tracked>(destroyed));
    EXPECT_NE(registry.get(h), nullptr);
    EXPECT_NE(registry.release(h), nullptr);
    EXPECT_EQ(destroyed.load(), 1);
    EXPECT_EQ(registry.get(h), nullptr);
    EXPECT_EQ(registry.release(h), nullptr);  // a second release is a no-op
    EXPECT_EQ(registry.get(0), nullptr);
    EXPECT_EQ(registry.get(12345), nullptr);
}

TEST(HandleRegistryTest, ReleaseWhileInUseDefersDestructionToTheLastUser) {
    std::atomic<int> destroyed{0};
    HandleRegistry<Tracked> registry;
    const int64_t h = registry.add(std::make_shared<Tracked>(destroyed));

    auto inFlight = registry.get(h);  // a call that started before the release
    registry.release(h);
    EXPECT_EQ(destroyed.load(), 0);
    EXPECT_EQ(registry.get(h), nullptr);  // a call that starts after it

    inFlight->uses.fetch_add(1);  // still valid memory
    inFlight.reset();
    EXPECT_EQ(destroyed.load(), 1);
}

TEST(HandleRegistryTest, ReleaseIfDropsOnlyMatchingObjects) {
    std::atomic<int> destroyed{0};
    HandleRegistry<Tracked> registry;
    const int64_t keep = registry.add(std::make_shared<Tracked>(destroyed, 1));
    registry.add(std::make_shared<Tracked>(destroyed, 2));
    registry.add(std::make_shared<Tracked>(destroyed, 2));

    auto released = registry.releaseIf([](const Tracked& t) { return t.tag == 2; });
    EXPECT_EQ(released.size(), 2u);
    EXPECT_EQ(registry.size(), 1u);
    EXPECT_NE(registry.get(keep), nullptr);
    released.clear();
    EXPECT_EQ(destroyed.load(), 2);
}

// The shape of the player crash: worker threads keep calling into an object
// while another thread releases its handle. Every call either gets the object
// and finishes on live memory, or gets null; the object is destroyed exactly
// once, after the last call that had it.
TEST(HandleRegistryTest, ConcurrentCallsDuringReleaseNeverSeeFreedMemory) {
    for (int round = 0; round < 50; ++round) {
        std::atomic<int> destroyed{0};
        HandleRegistry<Tracked> registry;
        const int64_t h = registry.add(std::make_shared<Tracked>(destroyed));

        std::atomic<bool> stop{false};
        std::atomic<int> callsAfterRelease{0};
        std::atomic<bool> released{false};
        std::vector<std::thread> workers;
        for (int t = 0; t < 4; ++t) {
            workers.emplace_back([&] {
                while (!stop.load()) {
                    auto object = registry.get(h);
                    if (!object) {
                        if (released.load()) callsAfterRelease.fetch_add(1);
                        continue;
                    }
                    object->uses.fetch_add(1);
                    std::this_thread::yield();
                    EXPECT_EQ(destroyed.load(), 0);  // alive for as long as we hold it
                    object->uses.fetch_add(1);
                }
            });
        }

        std::this_thread::sleep_for(std::chrono::microseconds(200));
        registry.release(h);
        released.store(true);
        std::this_thread::sleep_for(std::chrono::microseconds(200));
        stop.store(true);
        for (auto& w : workers) w.join();

        EXPECT_EQ(destroyed.load(), 1);
        EXPECT_GT(callsAfterRelease.load(), 0);
    }
}
