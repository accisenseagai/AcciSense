package me.capcom.smsgateway

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible
import androidx.fragment.app.Fragment
import androidx.fragment.app.FragmentManager
import androidx.preference.Preference
import androidx.preference.PreferenceFragmentCompat
import androidx.viewpager2.widget.ViewPager2
import me.capcom.smsgateway.databinding.ActivityMainBinding
import me.capcom.smsgateway.helpers.LocaleHelper
import me.capcom.smsgateway.ui.HolderFragment
import me.capcom.smsgateway.ui.HomeFragment
import me.capcom.smsgateway.ui.SettingsFragment

/**
 * AcciSense: a top bar with the screen's name, the three main screens (Home, Messages, Settings) behind a bottom bar,
 * and settings sub-screens opened over them (detailHost) with a back arrow, so the way back is always visible.
 */
class MainActivity : AppCompatActivity(), PreferenceFragmentCompat.OnPreferenceStartFragmentCallback {

    private lateinit var binding: ActivityMainBinding

    private val navIds = intArrayOf(R.id.nav_home, R.id.nav_messages, R.id.nav_settings)
    private val navTitles = intArrayOf(R.string.app_title, R.string.nav_messages, R.string.nav_settings)

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(LocaleHelper.onAttach(newBase))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        binding.viewPager.adapter = FragmentsAdapter(this)
        binding.viewPager.isUserInputEnabled = false   // screens change from the bottom bar only (no accidental swipes)
        binding.viewPager.offscreenPageLimit = 2
        binding.viewPager.registerOnPageChangeCallback(object : ViewPager2.OnPageChangeCallback() {
            override fun onPageSelected(position: Int) {
                binding.bottomNav.menu.findItem(navIds[position])?.isChecked = true
                updateTopBar()
            }
        })
        binding.bottomNav.setOnItemSelectedListener { item ->
            closeDetails()
            binding.viewPager.setCurrentItem(navIds.indexOf(item.itemId).coerceAtLeast(0), false)
            true
        }
        binding.bottomNav.setOnItemReselectedListener { closeDetails() }   // tapping the open screen again goes back to its top

        binding.toolbar.setNavigationOnClickListener { onBackPressedDispatcher.onBackPressed() }
        supportFragmentManager.addOnBackStackChangedListener { updateTopBar() }
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // Messages keeps its own stack (a message's details), in the Messages screen's fragment manager
                val inner = supportFragmentManager.primaryNavigationFragment?.childFragmentManager
                when {
                    supportFragmentManager.backStackEntryCount > 0 -> supportFragmentManager.popBackStack()
                    binding.viewPager.currentItem == TAB_INDEX_MESSAGES && (inner?.backStackEntryCount ?: 0) > 0 -> inner?.popBackStack()
                    binding.viewPager.currentItem != TAB_INDEX_HOME -> binding.viewPager.setCurrentItem(TAB_INDEX_HOME, false)
                    else -> { isEnabled = false; onBackPressedDispatcher.onBackPressed(); isEnabled = true }
                }
            }
        })

        processIntent(intent)
        updateTopBar()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        processIntent(intent)
    }

    private fun processIntent(intent: Intent) {
        val tabIndex = intent.getIntExtra(EXTRA_TAB_INDEX, TAB_INDEX_HOME)
        closeDetails()
        binding.viewPager.setCurrentItem(tabIndex, false)
    }

    /** A settings entry with a sub-screen: open it over the main screens, titled with the entry's name. */
    override fun onPreferenceStartFragment(caller: PreferenceFragmentCompat, pref: Preference): Boolean {
        val name = pref.fragment ?: return false
        val fragment = supportFragmentManager.fragmentFactory.instantiate(classLoader, name).apply {
            arguments = pref.extras
        }
        supportFragmentManager.beginTransaction()
            .setCustomAnimations(android.R.anim.fade_in, android.R.anim.fade_out, android.R.anim.fade_in, android.R.anim.fade_out)
            .replace(R.id.detailHost, fragment)
            .addToBackStack(pref.title?.toString()?.removeSuffix("…")?.removeSuffix("..."))
            .commit()
        return true
    }

    private fun closeDetails() {
        if (supportFragmentManager.backStackEntryCount > 0) {
            supportFragmentManager.popBackStack(null, FragmentManager.POP_BACK_STACK_INCLUSIVE)
        }
    }

    private fun updateTopBar() {
        val stack = supportFragmentManager.backStackEntryCount
        binding.detailHost.isVisible = stack > 0
        binding.toolbar.isVisible = stack > 0 || binding.viewPager.currentItem != TAB_INDEX_HOME   // Home has its own header
        // the newest named screen (a list's own detail screen has no name: it keeps its parent's)
        val detail = (stack - 1 downTo 0).asSequence().mapNotNull { supportFragmentManager.getBackStackEntryAt(it).name }.firstOrNull()
        binding.toolbar.title = if (stack > 0 && detail != null) detail else getString(navTitles[binding.viewPager.currentItem])
        binding.toolbar.navigationIcon = if (stack > 0) {
            androidx.appcompat.content.res.AppCompatResources.getDrawable(this, R.drawable.ic_arrow_back)
        } else null
        binding.toolbar.navigationContentDescription = if (stack > 0) getString(R.string.nav_back) else null
    }

    class FragmentsAdapter(activity: AppCompatActivity) :
        androidx.viewpager2.adapter.FragmentStateAdapter(activity) {

        override fun getItemCount(): Int = 3

        override fun createFragment(position: Int): Fragment {
            return when (position) {
                0 -> HomeFragment.newInstance()
                1 -> HolderFragment.newInstance()
                else -> SettingsFragment.newInstance()
            }
        }

    }

    companion object {
        const val TAB_INDEX_HOME = 0
        const val TAB_INDEX_MESSAGES = 1
        const val TAB_INDEX_SETTINGS = 2

        private const val EXTRA_TAB_INDEX = "tabIndex"

        fun starter(context: Context, tabIndex: Int): Intent {
            return Intent(context, MainActivity::class.java).apply {
                putExtra(EXTRA_TAB_INDEX, tabIndex)
            }
        }
    }
}
